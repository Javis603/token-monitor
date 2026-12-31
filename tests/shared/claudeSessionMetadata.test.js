'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  TITLE_MAX_CODE_POINTS,
  TITLE_READ_CHUNK_BYTES,
  claudeContextWindow,
  cleanTitle,
  readSessionContext,
  readSessionTitle
} = require('../../src/shared/providers/claude/sessionMetadata');

function fixture(lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-title-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return { dir, file };
}

test('readSessionTurnEnded follows the newest stop_reason, and tool_use is not an end', (t) => {
  // Claude stamps every assistant record with why it stopped. `tool_use` means
  // it paused to run tools and is still mid-turn; anything else means nothing
  // further is being generated. Treating tool_use as an end would mark almost
  // every working session as finished, which is the opposite mistake.
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const assistant = (stop) => JSON.stringify({ type: 'assistant', message: { id: `msg_${stop}`, stop_reason: stop } });

  const ended = fixture([assistant('tool_use'), assistant('end_turn')]);
  t.after(() => fs.rmSync(ended.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(ended.file, { cache: new Map() }), true);

  // The newest record wins: a tool_use after an end_turn is working again.
  const working = fixture([assistant('end_turn'), assistant('tool_use')]);
  t.after(() => fs.rmSync(working.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(working.file, { cache: new Map() }), false);

  // max_tokens and stop_sequence are ends too: generation stopped.
  const truncated = fixture([assistant('max_tokens')]);
  t.after(() => fs.rmSync(truncated.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(truncated.file, { cache: new Map() }), true);

  // A transcript that never recorded one reports no evidence rather than
  // guessing, which is distinct from `false` ("a turn is under way").
  const silent = fixture([JSON.stringify({ type: 'user', message: { content: 'hi' } })]);
  t.after(() => fs.rmSync(silent.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(silent.file, { cache: new Map() }), undefined);
  assert.equal(readSessionTurnEnded('', { cache: new Map() }), undefined);

  // A prompt accepted after a completion starts the next turn, so that
  // completion no longer describes the current one. Without this the old
  // `end_turn` latched and a session that had just been prompted still read as
  // finished — which is what a real transcript did on 57 of 196 sessions.
  const prompted = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', message: { content: 'next thing' } })]);
  t.after(() => fs.rmSync(prompted.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(prompted.file, { cache: new Map() }), false);

  // ...and the assistant answering again restores the reading.
  const answered = fixture([
    assistant('end_turn'),
    JSON.stringify({ type: 'user', message: { content: 'next thing' } }),
    assistant('end_turn')
  ]);
  t.after(() => fs.rmSync(answered.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(answered.file, { cache: new Map() }), true);

  // A tool_result shares the user type and must NOT retire the completion:
  // it is the plumbing of the turn in progress (14070 of 16393 user records on
  // one real machine), so treating it as a prompt would mark every working
  // session finished.
  const toolResult = fixture([
    assistant('end_turn'),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } })
  ]);
  t.after(() => fs.rmSync(toolResult.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(toolResult.file, { cache: new Map() }), true);

  // Neither does client bookkeeping that rides the same type.
  const bookkeeping = fixture([
    assistant('end_turn'),
    JSON.stringify({ type: 'user', isMeta: true, message: { content: 'caveat text' } })
  ]);
  t.after(() => fs.rmSync(bookkeeping.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(bookkeeping.file, { cache: new Map() }), true);

  // The state survives the append-only resume, which rebuilds the index from the
  // cached one rather than re-reading the whole file. A field dropped from that
  // carry-over silently reverts to the empty default on the next tick, so a
  // completion would come back from the dead the moment the transcript grows.
  const appended = fixture([assistant('end_turn')]);
  t.after(() => fs.rmSync(appended.dir, { recursive: true, force: true }));
  const appendCache = new Map();
  assert.equal(readSessionTurnEnded(appended.file, { cache: appendCache }), true);
  fs.appendFileSync(appended.file, JSON.stringify({ type: 'user', message: { content: 'keep going' } }) + '\n');
  assert.equal(readSessionTurnEnded(appended.file, { cache: appendCache }), false, 'the prompt must survive the append resume');

  // The three states are distinct, and a caller has to be able to tell them
  // apart: `true` = finished, `false` = a turn is under way, `undefined` = the
  // transcript states nothing. Collapsing the last two is what let a stale
  // `true` from an earlier tick survive, since only an explicit `false` can
  // clear it.
  const waiting = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', message: { content: 'go' } })]);
  t.after(() => fs.rmSync(waiting.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(waiting.file, { cache: new Map() }), false, 'a waiting prompt is active, not unknown');

  const midTool = fixture([assistant('tool_use')]);
  t.after(() => fs.rmSync(midTool.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(midTool.file, { cache: new Map() }), false, 'a tool pause is active, not unknown');

  // A record too large to hold is still read for its boundary. The scanner
  // drops anything past its line budget to bound memory, and the turn state
  // rides the same pass — so a pasted screenshot (real ones here reach 1.9 MB,
  // and 476 records exceed the 64 KiB guard) used to take the prompt with it and
  // leave the previous completion latched.
  const Huge = 'z'.repeat(300 * 1024);
  const bigPrompt = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: Huge }] } })]);
  t.after(() => fs.rmSync(bigPrompt.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(bigPrompt.file, { cache: new Map() }), false, 'an oversized prompt is still a prompt');

  // ...and an oversized record that is NOT a prompt must not be mistaken for one.
  const bigToolResult = fixture([
    assistant('end_turn'),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: Huge }] } })
  ]);
  t.after(() => fs.rmSync(bigToolResult.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(bigToolResult.file, { cache: new Map() }), true, 'an oversized tool_result does not retire the completion');

  // Client bookkeeping rides the same oversized shape.
  const bigMeta = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', isMeta: true, message: { content: Huge } })]);
  t.after(() => fs.rmSync(bigMeta.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(bigMeta.file, { cache: new Map() }), true, 'an oversized meta record is not a prompt');

  // An oversized ASSISTANT record closes with the field that decides the turn,
  // and on a record larger than one 256 KiB read chunk those closing bytes
  // arrive in the next chunk. They used to be dropped before the fragment scan
  // ran, so the reading from before the record survived: a huge answer that
  // paused for tools still looked like the finished turn it replaced.
  const bigAssistant = (stopReason) => JSON.stringify({
    type: 'assistant',
    message: { id: `msg_${stopReason}`, content: Huge, stop_reason: stopReason }
  });
  const stopped = fixture([assistant('end_turn'), bigAssistant('tool_use')]);
  t.after(() => fs.rmSync(stopped.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(stopped.file, { cache: new Map() }), false, 'the oversized assistant paused for tools');

  const finished = fixture([assistant('tool_use'), bigAssistant('end_turn')]);
  t.after(() => fs.rmSync(finished.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(finished.file, { cache: new Map() }), true, 'the oversized assistant finished the turn');

  // A transcript being written right now has no trailing newline at all, so the
  // oversized record ends at EOF rather than at a newline.
  const unterminated = fixture([]);
  t.after(() => fs.rmSync(unterminated.dir, { recursive: true, force: true }));
  fs.writeFileSync(unterminated.file, bigAssistant('end_turn'));
  assert.equal(readSessionTurnEnded(unterminated.file, { cache: new Map() }), true, 'an oversized record at EOF is still read');
  fs.writeFileSync(unterminated.file, bigAssistant('tool_use'));
  assert.equal(readSessionTurnEnded(unterminated.file, { cache: new Map() }), false, '...and its reason is the newer one');

  // EOF is often only a write boundary, not the end of the record: a transcript
  // being appended to stops mid-record, and the next tick reads only the new
  // bytes. The fragments therefore have to survive, or the suffix that arrives
  // later carries no head and can never be recognised as an assistant record
  // again — the completion would be lost for good.
  const resume = fixture([]);
  t.after(() => fs.rmSync(resume.dir, { recursive: true, force: true }));
  const resumeCache = new Map();
  const parted = bigAssistant('tool_use');
  const cut = parted.indexOf('"stop_reason"');
  // The earlier records are complete; only the oversized one is mid-write, so it
  // is unterminated exactly as a live transcript is.
  fs.writeFileSync(resume.file, [
    assistant('end_turn'),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'go on' }] } })
  ].join('\n') + '\n' + parted.slice(0, cut));
  // Half-written: the prompt already retired the old completion, and the new
  // record states no reason yet.
  assert.equal(readSessionTurnEnded(resume.file, { cache: resumeCache }), false, 'a half-written answer is not a finished turn');
  // The writer finishes the record on a later tick, same cache.
  fs.appendFileSync(resume.file, parted.slice(cut) + '\n');
  assert.equal(readSessionTurnEnded(resume.file, { cache: resumeCache }), false, 'the appended stop_reason is read');

  // ...and the same resume can turn the reading back on.
  const resumeEnded = fixture([]);
  t.after(() => fs.rmSync(resumeEnded.dir, { recursive: true, force: true }));
  const endedCache = new Map();
  const endedPart = bigAssistant('end_turn');
  const endedCut = endedPart.indexOf('"stop_reason"');
  fs.writeFileSync(resumeEnded.file, [
    assistant('tool_use'),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: 'go on' }] } })
  ].join('\n') + '\n' + endedPart.slice(0, endedCut));
  assert.equal(readSessionTurnEnded(resumeEnded.file, { cache: endedCache }), false, 'still generating');
  fs.appendFileSync(resumeEnded.file, endedPart.slice(endedCut) + '\n');
  assert.equal(readSessionTurnEnded(resumeEnded.file, { cache: endedCache }), true, 'the completed answer is read from the suffix');

  // The oversized path has to accept exactly what the ordinary parser accepts,
  // or the same record is a prompt when it fits on one line and not a prompt
  // when it does not. A plain string content is one of those shapes: Claude
  // writes it for a pasted blob, and `isUserPrompt` already treats it as a real
  // prompt, while the fragment scan used to look only for array blocks.
  const stringPrompt = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', message: { content: Huge } })]);
  t.after(() => fs.rmSync(stringPrompt.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(stringPrompt.file, { cache: new Map() }), false, 'an oversized string prompt is still a prompt');

  // ...and a blank string is not one, which the ordinary parser also rejects.
  const blankString = fixture([assistant('end_turn'), JSON.stringify({ type: 'user', message: { content: ' '.repeat(300 * 1024) } })]);
  t.after(() => fs.rmSync(blankString.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(blankString.file, { cache: new Map() }), true, 'whitespace is not a prompt at any size');

  // The title still resolves from the same shared index, so asking for both
  // costs one pass rather than two.
  const both = fixture([
    JSON.stringify({ type: 'ai-title', aiTitle: 'Shared pass' }),
    assistant('end_turn')
  ]);
  t.after(() => fs.rmSync(both.dir, { recursive: true, force: true }));
  const cache = new Map();
  assert.equal(readSessionTurnEnded(both.file, { cache }), true);
  assert.equal(readSessionTitle(both.file, { cache }), 'Shared pass');
});

test('readSessionTurnEnded does not treat a local slash command like /compact as a new turn', (t) => {
  // Claude Desktop has no live registry, so a manual /compact is read from the
  // transcript alone. The client writes the command and its output as plain
  // user records after the summary, and no response follows: counting them as
  // prompts left the session running until the recency window expired.
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const assistant = (stop) => JSON.stringify({ type: 'assistant', message: { id: `msg_${stop}`, stop_reason: stop } });
  const user = (content, extra = {}) => JSON.stringify({ type: 'user', ...extra, message: { role: 'user', content } });
  const caveat = user('<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</local-command-caveat>', { isMeta: true });
  const compactCommand = user('<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>');
  const compacted = user('<local-command-stdout>Compacted </local-command-stdout>');
  const manualCompact = [
    assistant('end_turn'),
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } }),
    user('This session is being continued from a previous conversation.', { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    caveat,
    compactCommand,
    compacted,
    JSON.stringify({ type: 'attachment' })
  ];
  const compact = fixture(manualCompact);
  t.after(() => fs.rmSync(compact.dir, { recursive: true, force: true }));
  const cache = new Map();
  assert.equal(readSessionTurnEnded(compact.file, { cache }), true, 'a local command does not reopen the finished turn');

  // The caveat covers only the command it introduces; a later prompt still starts a turn.
  fs.appendFileSync(compact.file, `${user('next thing')}\n`);
  assert.equal(readSessionTurnEnded(compact.file, { cache }), false);

  // Without a caveat the command was sent to the model (a prompt command such
  // as /goal is followed by its expansion and a response), so it is a prompt.
  const promptCommand = fixture([assistant('end_turn'), user('<command-name>/goal</command-name>\n<command-message>goal</command-message>\n<command-args>ship it</command-args>')]);
  t.after(() => fs.rmSync(promptCommand.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(promptCommand.file, { cache: new Map() }), false);

  // An append-only resume can stop between the caveat and the command it introduces.
  const split = fixture(manualCompact.slice(0, 4));
  t.after(() => fs.rmSync(split.dir, { recursive: true, force: true }));
  const splitCache = new Map();
  assert.equal(readSessionTurnEnded(split.file, { cache: splitCache }), true);
  fs.appendFileSync(split.file, `${compactCommand}\n${compacted}\n`);
  assert.equal(readSessionTurnEnded(split.file, { cache: splitCache }), true, 'the caveat survives the append resume');

  // A scan can also stop after the command but before its newline. The record
  // is applied at EOF and read again once the line ends, and both readings
  // must see the caveat, for ordinary and oversized command records alike.
  for (const [label, command] of [['ordinary', compactCommand],
    ['oversized', user(`<command-name>/context</command-name><command-args>${'a'.repeat(100 * 1024)}</command-args>`)]]) {
    const open = fixture([]);
    t.after(() => fs.rmSync(open.dir, { recursive: true, force: true }));
    fs.writeFileSync(open.file, `${manualCompact.slice(0, 4).join('\n')}\n${command}`);
    const openCache = new Map();
    assert.equal(readSessionTurnEnded(open.file, { cache: openCache }), true, `${label} command at EOF`);
    fs.appendFileSync(open.file, `\n${compacted}\n`);
    assert.equal(readSessionTurnEnded(open.file, { cache: openCache }), true, `${label} command read again after its newline`);
  }

  // The oversized path agrees with the ordinary parser on local command output.
  const bigOutput = fixture([assistant('end_turn'), caveat, user('<command-name>/context</command-name>'),
    user(`<local-command-stdout>${'z'.repeat(300 * 1024)}</local-command-stdout>`)]);
  t.after(() => fs.rmSync(bigOutput.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(bigOutput.file, { cache: new Map() }), true, 'oversized command output is not a prompt');
});

test('readSessionTurnEnded treats a user interrupt as the end of the turn', (t) => {
  // Desktop's "rewind to here" stops the running turn in the old session, then
  // forks a new one with the same title. The old transcript ends mid tool_use
  // with the interrupt marker, and reading that as a prompt showed both
  // sessions running side by side.
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const text = (value) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: value }] } });
  const lines = [
    text('ship it'),
    JSON.stringify({ type: 'assistant', message: { id: 'msg_1', stop_reason: 'tool_use' } }),
    JSON.stringify({ type: 'user', toolUseResult: 'User rejected tool use', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'The user doesn\'t want to proceed with this tool use.' }] } }),
    text('[Request interrupted by user for tool use]')
  ];
  const rewound = fixture(lines);
  t.after(() => fs.rmSync(rewound.dir, { recursive: true, force: true }));
  const cache = new Map();
  assert.equal(readSessionTurnEnded(rewound.file, { cache }), true);

  // A prompt after the interrupt starts the next turn as usual.
  fs.appendFileSync(rewound.file, `${text('try again')}\n`);
  assert.equal(readSessionTurnEnded(rewound.file, { cache }), false);

  // Stopped before any response arrived: the turn is over, not still open.
  const early = fixture([text('ship it'), text('[Request interrupted by user]')]);
  t.after(() => fs.rmSync(early.dir, { recursive: true, force: true }));
  assert.equal(readSessionTurnEnded(early.file, { cache: new Map() }), true);
});

test('Claude session context uses the latest API input occupancy and model capacity', (t) => {
  const assistant = ({ model, input, write, read, output = 0 }) => JSON.stringify({
    type: 'assistant',
    message: {
      model,
      stop_reason: 'end_turn',
      usage: {
        input_tokens: input,
        cache_creation_input_tokens: write,
        cache_read_input_tokens: read,
        output_tokens: output
      }
    }
  });
  const { dir, file } = fixture([
    assistant({ model: 'claude-sonnet-4-5-20250929', input: 500, write: 1_000, read: 48_000 }),
    assistant({ model: 'claude-opus-5', input: 700, write: 2_000, read: 120_000, output: 9_999 })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    // Claude Code's official used_percentage excludes output_tokens.
    contextTokens: 122_700,
    contextWindow: 1_000_000
  });
  assert.equal(claudeContextWindow('claude-sonnet-4-5-20250929'), 200_000);
  assert.equal(claudeContextWindow('claude-opus-4-6'), 200_000);
  assert.equal(claudeContextWindow('us.anthropic.claude-opus-4-8-v1:0'), 200_000);
  assert.equal(claudeContextWindow('us.anthropic.claude-sonnet-5-v1:0'), 1_000_000);
  assert.equal(claudeContextWindow('global.anthropic.claude-sonnet-5-v1:0'), 1_000_000);
  assert.equal(claudeContextWindow('anthropic.claude-sonnet-5'), 1_000_000);
  assert.equal(claudeContextWindow('gateway/anthropic.claude-sonnet-5'), 200_000);
  assert.equal(claudeContextWindow('deepseek-v4.1-flash'), 200_000);
  assert.equal(claudeContextWindow('deepseek-v4.1-flash[1m]'), 1_000_000);
  assert.equal(claudeContextWindow('claude-ocx2-command-code--deepseek-v4.1-flash'), 200_000);
  assert.equal(claudeContextWindow(''), 0);
});

test('Claude session context uses the final message iteration instead of the usage rollup', (t) => {
  const assistant = (usage, content = 'done') => JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-opus-5',
      role: 'assistant',
      content,
      stop_reason: 'end_turn',
      usage
    }
  });
  const rollup = {
    input_tokens: 248,
    cache_creation_input_tokens: 88,
    cache_read_input_tokens: 802_062,
    iterations: [
      { type: 'message', input_tokens: 2, cache_creation_input_tokens: 88, cache_read_input_tokens: 400_987 },
      { type: 'message', input_tokens: 246, cache_creation_input_tokens: 0, cache_read_input_tokens: 401_075 }
    ]
  };
  const advisorRollup = {
    input_tokens: 4,
    cache_creation_input_tokens: 3_249,
    cache_read_input_tokens: 1_031_027,
    iterations: [
      { type: 'message', input_tokens: 2, cache_creation_input_tokens: 783, cache_read_input_tokens: 515_122 },
      { type: 'advisor_message', input_tokens: 516_328, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      { type: 'message', input_tokens: 2, cache_creation_input_tokens: 2_466, cache_read_input_tokens: 515_905 }
    ]
  };
  const topLevelZero = {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    iterations: [
      { type: 'message', input_tokens: 2, cache_creation_input_tokens: 534, cache_read_input_tokens: 231_281 }
    ]
  };

  const ordinary = fixture([assistant(rollup)]);
  t.after(() => fs.rmSync(ordinary.dir, { recursive: true, force: true }));
  assert.deepEqual(readSessionContext(ordinary.file, { cache: new Map() }), {
    contextTokens: 401_321,
    contextWindow: 1_000_000
  });

  fs.writeFileSync(ordinary.file, `${assistant(advisorRollup)}\n`);
  assert.deepEqual(readSessionContext(ordinary.file, { cache: new Map() }), {
    contextTokens: 518_373,
    contextWindow: 1_000_000
  });

  // Real Claude transcripts can zero the top-level counters while retaining
  // the actual request measurement in a single message iteration. The rollup
  // is not a fallback in that shape: it would preserve a stale older gauge.
  fs.writeFileSync(ordinary.file, `${assistant(topLevelZero)}\n`);
  assert.deepEqual(readSessionContext(ordinary.file, { cache: new Map() }), {
    contextTokens: 231_817,
    contextWindow: 1_000_000
  });

  // The bounded fragment reader must use exactly the same iteration semantics.
  // Otherwise crossing the 64 KiB record limit changes the displayed gauge.
  const oversized = fixture([assistant(advisorRollup, 'x'.repeat(300 * 1024))]);
  t.after(() => fs.rmSync(oversized.dir, { recursive: true, force: true }));
  assert.deepEqual(readSessionContext(oversized.file, { cache: new Map() }), {
    contextTokens: 518_373,
    contextWindow: 1_000_000
  });
});

test('Claude session context uses the fallback iteration that served the response', (t) => {
  const usage = {
    input_tokens: 252,
    cache_creation_input_tokens: 1_300,
    cache_read_input_tokens: 220_000,
    iterations: [
      {
        type: 'message',
        model: 'claude-fable-5',
        input_tokens: 2,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 100_000
      },
      {
        type: 'fallback_message',
        model: 'claude-opus-4-8',
        input_tokens: 250,
        cache_creation_input_tokens: 1_000,
        cache_read_input_tokens: 120_000
      }
    ]
  };
  const assistant = (content) => JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-opus-4-8',
      role: 'assistant',
      content,
      stop_reason: 'end_turn',
      usage
    }
  });
  const ordinary = fixture([assistant('served by the fallback')]);
  t.after(() => fs.rmSync(ordinary.dir, { recursive: true, force: true }));
  assert.deepEqual(readSessionContext(ordinary.file, { cache: new Map() }), {
    contextTokens: 121_250,
    contextWindow: 1_000_000
  });

  // Crossing the bounded-record threshold must not fall back to the declined
  // primary attempt just because the usage object is read from tail fragments.
  const oversized = fixture([assistant('x'.repeat(300 * 1024))]);
  t.after(() => fs.rmSync(oversized.dir, { recursive: true, force: true }));
  assert.deepEqual(readSessionContext(oversized.file, { cache: new Map() }), {
    contextTokens: 121_250,
    contextWindow: 1_000_000
  });
});

test('Claude session context clears on compaction and repopulates on the next response', (t) => {
  const usage = (tokens) => JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-haiku-4-5-20251001',
      stop_reason: 'end_turn',
      usage: { input_tokens: tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
    }
  });
  const { dir, file } = fixture([usage(80_000)]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();

  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 80_000, contextWindow: 200_000 });
  fs.appendFileSync(file, `${JSON.stringify({ type: 'system', subtype: 'compact_boundary', compactMetadata: {} })}\n`);
  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 0, contextWindow: 0 });
  fs.appendFileSync(file, `${usage(12_000)}\n`);
  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 12_000, contextWindow: 200_000 });
  fs.appendFileSync(file, `${JSON.stringify({
    type: 'user',
    isCompactSummary: true,
    message: { content: 'x'.repeat(300 * 1024) }
  })}\n`);
  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 0, contextWindow: 0 });
});

test('Claude session context survives oversized assistant field ordering', (t) => {
  const contentFirst = JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_big',
      type: 'message',
      role: 'assistant',
      content: 'x'.repeat(300 * 1024),
      model: 'claude-sonnet-5',
      stop_reason: 'end_turn',
      usage: { input_tokens: 1_000, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 300_000 }
    }
  });
  const modelFirst = JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_bigger',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: 'x'.repeat(300 * 1024),
      stop_reason: 'end_turn',
      usage: { input_tokens: 4_000, cache_creation_input_tokens: 5_000, cache_read_input_tokens: 600_000 }
    }
  });
  const nestedUsage = JSON.stringify({
    type: 'assistant',
    message: {
      id: 'msg_nested_usage',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'text', text: 'x'.repeat(300 * 1024) },
        {
          type: 'tool_use',
          input: {
            model: 'nested-model',
            usage: { input_tokens: 7 }
          }
        }
      ],
      model: 'claude-sonnet-5',
      stop_reason: 'tool_use',
      usage: { input_tokens: 4_000, cache_creation_input_tokens: 5_000, cache_read_input_tokens: 600_000 }
    }
  });
  const { dir, file } = fixture([contentFirst]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 303_000,
    contextWindow: 1_000_000
  });

  fs.writeFileSync(file, `${modelFirst}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 609_000,
    contextWindow: 1_000_000
  });

  fs.writeFileSync(file, `${nestedUsage}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 609_000,
    contextWindow: 1_000_000
  });
});

test('Claude session context ignores malformed usage instead of clearing a valid reading', (t) => {
  const valid = JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-sonnet-4-5-20250929',
      stop_reason: 'end_turn',
      usage: { input_tokens: 20_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 50_000 }
    }
  });
  const malformed = JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-sonnet-5',
      stop_reason: 'end_turn',
      usage: { cache_creation_input_tokens: 2_000, cache_read_input_tokens: 100_000 }
    }
  });
  const { dir, file } = fixture([valid, malformed]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 71_000,
    contextWindow: 200_000
  });
});

test('Claude session context keeps its reading through zero-occupancy client notices', (t) => {
  // Claude writes its own turns as assistant records with a full `usage`
  // object whose counters are all zero: the session-limit notice, an API
  // error, and the "No response requested." acknowledgement. Each is a valid
  // record but not a measurement, and treating it as one blanked a gauge whose
  // window still held the previous turn. On one real machine 38 transcripts
  // ended on one of these, 27 of them the session-limit notice.
  const assistant = (usage, model = 'claude-opus-5') => JSON.stringify({
    type: 'assistant',
    message: { model, stop_reason: 'stop_sequence', usage }
  });
  const zeroed = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 };
  const { dir, file } = fixture([
    assistant({ input_tokens: 2_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 254_936 })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();

  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 257_936, contextWindow: 1_000_000 });

  fs.appendFileSync(file, `${assistant(zeroed, '<synthetic>')}\n`);
  assert.deepEqual(readSessionContext(file, { cache }), {
    contextTokens: 257_936,
    contextWindow: 1_000_000
  });

  // Still measured against the model that actually answered, so a later turn
  // replaces it rather than the notice pinning the old reading.
  fs.appendFileSync(file, `${assistant({ input_tokens: 1_500, cache_creation_input_tokens: 0, cache_read_input_tokens: 51_000 })}\n`);
  assert.deepEqual(readSessionContext(file, { cache }), { contextTokens: 52_500, contextWindow: 1_000_000 });
});

test('oversized records are recognized when the root discriminator lands past the head', (t) => {
  // Claude serializes a record's `message` before its root `type`. An oversized
  // `content` therefore pushes the root discriminator past the 64 KiB head, so
  // reading the head alone classified the record as neither assistant nor user:
  // the context reading stayed at the previous turn, and an oversized prompt did
  // not start a new one. Every oversized assistant record on one real machine
  // put `"type":"assistant"` at byte 68k-93k, never inside the head.
  const huge = 'x'.repeat(300 * 1024);
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const realAssistant = JSON.stringify({
    parentUuid: 'p1',
    isSidechain: false,
    message: {
      id: 'msg_big',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: [{ type: 'text', text: huge }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 2_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 254_936, output_tokens: 40 }
    },
    apiBlockIndex: 0,
    type: 'assistant',
    uuid: 'u1',
    timestamp: '2026-01-01T00:00:00.000Z'
  });
  const prior = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_prior', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 51_000 } }
  });
  const realPrompt = JSON.stringify({
    parentUuid: 'p2',
    isSidechain: false,
    message: { role: 'user', content: [{ type: 'text', text: huge }] },
    apiBlockIndex: 0,
    type: 'user',
    uuid: 'u2',
    timestamp: '2026-01-01T00:00:01.000Z'
  });
  const finished = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_done', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 100 } }
  });

  const { dir, file } = fixture([prior, realAssistant]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 257_936,
    contextWindow: 1_000_000
  });

  fs.writeFileSync(file, `${finished}\n${realPrompt}\n`);
  assert.equal(readSessionTurnEnded(file, { cache: new Map() }), false, 'an oversized prompt still starts a turn');

  // The in-head role is the reliable signal, so a tool input naming another
  // record type must not change how the record is read.
  const nestedType = JSON.stringify({
    parentUuid: 'p3',
    isSidechain: false,
    message: {
      id: 'msg_nested',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'tool_use', input: { type: 'user', text: huge } }],
      model: 'claude-opus-5',
      stop_reason: 'tool_use',
      usage: { input_tokens: 3_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 40_000 }
    },
    apiBlockIndex: 0,
    type: 'assistant',
    uuid: 'u3',
    timestamp: '2026-01-01T00:00:02.000Z'
  });
  fs.writeFileSync(file, `${nestedType}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 43_000,
    contextWindow: 1_000_000
  });
  assert.equal(readSessionTurnEnded(file, { cache: new Map() }), false, 'a tool_use pause is not an end');
});

test('an oversized assistant record applies usage even when stop_reason is null', (t) => {
  // The ordinary path applies usage whether or not stop_reason states anything,
  // because both live on the same assistant record. Claude persists
  // `stop_reason: null` on real transcripts while still writing valid counters,
  // and the quoted-value match cannot see an unquoted null. Guarding the usage
  // read behind that match therefore skipped a real reading on an oversized
  // record that the same response would have updated at normal size.
  const huge = 'y'.repeat(300 * 1024);
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const nullStop = JSON.stringify({
    parentUuid: 'p1',
    isSidechain: false,
    message: {
      id: 'msg_null',
      type: 'message',
      role: 'assistant',
      model: 'claude-opus-5',
      content: [{ type: 'thinking', thinking: huge }],
      stop_reason: null,
      usage: { input_tokens: 4_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 194_000 }
    },
    apiBlockIndex: 0,
    type: 'assistant',
    uuid: 'u1',
    timestamp: '2026-01-01T00:00:00.000Z'
  });
  const prior = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_prior', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 51_000 } }
  });
  const { dir, file } = fixture([prior, nullStop]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 199_000,
    contextWindow: 1_000_000
  });

  // A null stop_reason states nothing about the turn, so the boundary keeps the
  // previous reading rather than being retired by an absent reason.
  assert.equal(readSessionTurnEnded(file, { cache: new Map() }), true, 'a null stop_reason is not evidence of an active turn');
});

test('an oversized record written halfway through usage keeps the previous reading', (t) => {
  // The reader runs on a transcript being appended to, so it can catch a record
  // whose `usage` object has only begun. `input_tokens` is written first, and a
  // cache counter the writer has not reached yet looks exactly like the optional
  // one a complete response may omit, so a partial object would publish a
  // fraction of the next request and keep it if the writer never finished.
  const huge = 'w'.repeat(300 * 1024);
  const prior = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_prior', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 5_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 46_005 } }
  });
  const halfway = '{"parentUuid":"p1","isSidechain":false,"message":{"id":"msg_big","type":"message","role":"assistant","model":"claude-opus-5","content":[{"type":"thinking","thinking":"'
    + huge
    + '"}],"stop_reason":"end_turn","usage":{"input_tokens":4000,';
  const rest = '"cache_creation_input_tokens":1000,"cache_read_input_tokens":194000,"output_tokens":5}}\n';
  const { dir, file } = fixture([prior]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();

  // The oversized record is mid-write at EOF with no newline yet.
  fs.appendFileSync(file, halfway);
  assert.deepEqual(readSessionContext(file, { cache }), {
    contextTokens: 51_005,
    contextWindow: 1_000_000
  });

  // Only once the usage object closes does the measurement replace it.
  fs.appendFileSync(file, rest);
  assert.deepEqual(readSessionContext(file, { cache }), {
    contextTokens: 199_000,
    contextWindow: 1_000_000
  });
});

test('a null stop_reason leaves the turn state unchanged at either record size', (t) => {
  // A null or missing stop_reason is a streamed or aborted record whose turn
  // state is unknown, so it must not retire the prompt it answered. The ordinary
  // path used to clear that flag regardless of the reason while the oversized
  // path already held it, making the same record read as finished at normal size
  // and active once it passed the head budget.
  const huge = 'v'.repeat(300 * 1024);
  const { readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const finished = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_done', model: 'claude-opus-5', stop_reason: 'end_turn', usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 100 } }
  });
  const prompt = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'keep going' }] } });
  const usage = { input_tokens: 4_000, cache_creation_input_tokens: 1_000, cache_read_input_tokens: 194_000 };
  const smallNull = JSON.stringify({
    type: 'assistant',
    message: { id: 'msg_null_small', model: 'claude-opus-5', stop_reason: null, usage }
  });
  const bigNull = '{"parentUuid":"p2","isSidechain":false,"message":{"id":"msg_null_big","type":"message","role":"assistant","model":"claude-opus-5","content":[{"type":"thinking","thinking":"'
    + huge
    + '"}],"stop_reason":null,"usage":' + JSON.stringify(usage) + '},"type":"assistant","uuid":"u2","timestamp":"2026-01-01T00:00:00.000Z"}';

  const small = fixture([finished, prompt, smallNull]);
  t.after(() => fs.rmSync(small.dir, { recursive: true, force: true }));
  const big = fixture([finished, prompt, bigNull]);
  t.after(() => fs.rmSync(big.dir, { recursive: true, force: true }));

  const smallEnded = readSessionTurnEnded(small.file, { cache: new Map() });
  const bigEnded = readSessionTurnEnded(big.file, { cache: new Map() });
  assert.equal(smallEnded, false, 'a null stop_reason does not retire the prompt it answered');
  assert.equal(bigEnded, smallEnded, 'the same record reads the same at either size');
  assert.deepEqual(readSessionContext(big.file, { cache: new Map() }), {
    contextTokens: 199_000,
    contextWindow: 1_000_000
  });
});

test('Claude session context distinguishes absent from malformed optional cache counters', (t) => {
  const assistant = (usage) => JSON.stringify({
    type: 'assistant',
    message: {
      model: 'claude-sonnet-4-5-20250929',
      stop_reason: 'end_turn',
      usage
    }
  });
  const { dir, file } = fixture([
    assistant({ input_tokens: 100_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 20_000 }),
    assistant({ input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 'broken' })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 120_000,
    contextWindow: 200_000
  });

  fs.writeFileSync(file, `${assistant({
    input_tokens: 100_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 20_000
  })}\n${assistant({
    input_tokens: 1_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 1.5
  })}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 120_000,
    contextWindow: 200_000
  });

  fs.writeFileSync(file, `${assistant({
    input_tokens: 100_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 20_000
  })}\n${assistant({
    input_tokens: '1.5',
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0
  })}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 120_000,
    contextWindow: 200_000
  });

  const oversizedMalformed = JSON.stringify({
    type: 'assistant',
    message: {
      content: 'x'.repeat(300 * 1024),
      model: 'claude-sonnet-4-5-20250929',
      stop_reason: 'end_turn',
      usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 'broken' }
    }
  });
  fs.writeFileSync(file, `${assistant({
    input_tokens: 100_000,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 20_000
  })}\n${oversizedMalformed}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 120_000,
    contextWindow: 200_000
  });

  fs.writeFileSync(file, `${assistant({ input_tokens: 50_000 })}\n`);
  assert.deepEqual(readSessionContext(file, { cache: new Map() }), {
    contextTokens: 50_000,
    contextWindow: 200_000
  });
});

test('Claude session metadata reads the persisted AI title without exposing prompts', (t) => {
  const { dir, file } = fixture([
    JSON.stringify({ type: 'user', message: { content: 'private prompt' } }),
    JSON.stringify({ type: 'ai-title', aiTitle: '  Improve   session list  ' }),
    JSON.stringify({ type: 'assistant', message: { content: 'private answer' } })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(readSessionTitle(file), 'Improve session list');
});

test('Claude session metadata stays empty when no AI title was persisted', (t) => {
  const { dir, file } = fixture([
    JSON.stringify({ type: 'user', message: { content: 'do not use this as a title' } })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(readSessionTitle(file), '');
});

test('Claude session metadata prefers a persisted custom title', (t) => {
  const { dir, file } = fixture([
    JSON.stringify({ type: 'ai-title', aiTitle: 'Generated title' }),
    JSON.stringify({ type: 'custom-title', customTitle: 'My own title' })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(readSessionTitle(file), 'My own title');
});

test('Claude session metadata invalidates a cached miss when the transcript grows', (t) => {
  const { dir, file } = fixture([JSON.stringify({ type: 'user' })]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();

  assert.equal(readSessionTitle(file, { cache }), '');
  fs.appendFileSync(file, `${JSON.stringify({ type: 'ai-title', aiTitle: 'Arrived later' })}\n`);
  assert.equal(readSessionTitle(file, { cache }), 'Arrived later');
});

test('Claude session metadata finds a custom title anywhere in a long transcript', (t) => {
  const padding = `${JSON.stringify({ type: 'user', padding: 'x'.repeat(TITLE_READ_CHUNK_BYTES * 2) })}\n`;
  const { dir, file } = fixture([]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(file, `${padding}${JSON.stringify({ type: 'custom-title', customTitle: 'Middle title' })}\n${padding}`);
  assert.equal(readSessionTitle(file, { cache: new Map() }), 'Middle title');
});

test('Claude session metadata keeps a discovered custom title and reads only appended bytes', (t) => {
  const longTitle = 'x'.repeat(TITLE_MAX_CODE_POINTS + 20);
  const padding = `${JSON.stringify({ type: 'user', padding: 'x'.repeat(TITLE_READ_CHUNK_BYTES * 2) })}\n`;
  const { dir, file } = fixture([
    JSON.stringify({ type: 'custom-title', customTitle: longTitle })
  ]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();
  let bytesRead = 0;
  const measuredFs = {
    ...fs,
    readSync(...args) {
      const count = fs.readSync(...args);
      bytesRead += count;
      return count;
    }
  };

  assert.equal(Array.from(cleanTitle(longTitle)).length, TITLE_MAX_CODE_POINTS);
  assert.equal(readSessionTitle(file, { cache, fs: measuredFs }), cleanTitle(longTitle));

  fs.appendFileSync(file, padding);
  const appendedBytes = Buffer.byteLength(padding);
  bytesRead = 0;
  assert.equal(readSessionTitle(file, { cache, fs: measuredFs }), cleanTitle(longTitle));
  assert.equal(bytesRead, appendedBytes);
});

test('Claude session metadata indexes title records appended before a large write', (t) => {
  const { dir, file } = fixture([JSON.stringify({ type: 'ai-title', aiTitle: 'Generated title' })]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cache = new Map();

  assert.equal(readSessionTitle(file, { cache }), 'Generated title');
  fs.appendFileSync(file, [
    JSON.stringify({ type: 'custom-title', customTitle: 'Renamed title' }),
    JSON.stringify({ type: 'user', padding: 'x'.repeat(TITLE_READ_CHUNK_BYTES * 2) })
  ].join('\n') + '\n');

  assert.equal(readSessionTitle(file, { cache }), 'Renamed title');
});

test('Claude resolver keeps a turn open while a background subagent is still working', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-subagent-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, '.claude', 'projects', 'p');
  const subagents = path.join(project, 's', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  const main = path.join(project, 's.jsonl');
  fs.writeFileSync(main, `${JSON.stringify({ type: 'assistant', message: { id: 'm1', stop_reason: 'end_turn' } })}\n`);
  const agent = path.join(subagents, 'agent-a.jsonl');
  const meta = path.join(subagents, 'agent-a.meta.json');
  const at = (file, seconds) => fs.utimesSync(file, seconds, seconds);
  const turnEnded = () => resolveSessionMetadata(new Set(['s']), {
    home,
    deps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    metadata: new Map(),
    fileSessionMetadata: (_id, _file, cached) => ({ ...cached })
  }).get('s').turnEnded;

  assert.equal(turnEnded(), true, 'no subagents: the main turn end stands');
  fs.writeFileSync(agent, '{}\n');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'worker', finished: false }));
  at(main, 1000); at(agent, 2000);
  assert.equal(turnEnded(), false, 'an unfinished subagent wrote after the turn ended');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'worker', finished: true }));
  assert.equal(turnEnded(), true, 'a finished subagent does not hold the turn open');
  fs.rmSync(meta);
  assert.equal(turnEnded(), false, 'without meta, the newer subagent transcript is the evidence');
  at(agent, 500);
  assert.equal(turnEnded(), true, 'a subagent older than the main transcript is not current work');
});

test('Claude resolver checks background subagents only inside the running window', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const { RUNNING_WINDOW_MS } = require('../../src/shared/sessionLive');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-subagent-window-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, '.claude', 'projects', 'p');
  const subagents = path.join(project, 's', 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  const main = path.join(project, 's.jsonl');
  fs.writeFileSync(main, `${JSON.stringify({ type: 'assistant', message: { id: 'm1', stop_reason: 'end_turn' } })}\n`);
  const agent = path.join(subagents, 'agent-a.jsonl');
  fs.writeFileSync(agent, '{}\n');
  fs.writeFileSync(path.join(subagents, 'agent-a.meta.json'), JSON.stringify({ agentType: 'worker' }));
  fs.utimesSync(main, 1000, 1000);
  fs.utimesSync(agent, 2000, 2000);
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const iso = (ms) => new Date(ms).toISOString();
  const calls = [];
  const spyFs = {
    ...fs,
    statSync: (file, ...rest) => { calls.push(['stat', file]); return fs.statSync(file, ...rest); },
    readdirSync: (dir, ...rest) => { calls.push(['readdir', dir]); return fs.readdirSync(dir, ...rest); }
  };
  const resolve = ({ transcriptAt, rowAt }) => {
    calls.length = 0;
    return resolveSessionMetadata(new Set(['s']), {
      home,
      now,
      deps: { scopedHome: true, claudeMetadataDeps: { cache: new Map(), fs: spyFs } },
      metadata: new Map([['claude:s', { lastUsedAt: iso(transcriptAt) }]]),
      periods: { today: { sessions: { 'claude:s': { client: 'claude', sessionId: 's', lastUsedAt: iso(rowAt) } } } },
      fileSessionMetadata: (_id, _file, cached) => ({ ...cached })
    }).get('s').turnEnded;
  };
  const count = (kind, file) => calls.filter(([k, f]) => k === kind && f === file).length;

  const old = now - RUNNING_WINDOW_MS - 1;
  assert.equal(resolve({ transcriptAt: old, rowAt: old }), true,
    'a session already idle keeps the transcript turn end');
  assert.equal(count('readdir', subagents), 0, 'an idle session does not list subagents/');
  assert.equal(count('stat', main), 1, 'only the title index stats the main transcript');

  assert.equal(resolve({ transcriptAt: old, rowAt: now - 1000 }), false,
    'subagent usage in the scanned row keeps the window open after the main transcript went quiet');
  assert.equal(count('readdir', subagents), 1);
  assert.equal(count('stat', main), 1, 'the subagent check reuses the indexed mtime');

  assert.equal(resolve({ transcriptAt: now + 60_000, rowAt: now + 60_000 }), false,
    'a timestamp ahead of the clock still counts as recent');
});

test('Claude resolver falls back to the Desktop sidebar title when the transcript has none', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-desktop-title-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projects, { recursive: true });
  // A Remote Control spawn has no title record; a local session carries Desktop's title itself.
  fs.writeFileSync(path.join(projects, 'remote.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
  fs.writeFileSync(path.join(projects, 'local.jsonl'), `${JSON.stringify({ type: 'custom-title', customTitle: 'Transcript title' })}\n`);
  const store = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  const desktop = (name, session) => fs.writeFileSync(path.join(store, name), JSON.stringify(session));
  desktop('local_a.json', { cliSessionId: 'remote', title: '  Desktop   title ', remoteControlSpawn: { rcChild: false } });
  desktop('local_b.json', { cliSessionId: 'local', title: 'Stale Desktop title' });
  desktop('local_c.json', { cliSessionId: 'unrequested', title: 'Other session' });
  fs.writeFileSync(path.join(store, 'local_torn.json'), '{"cliSessionId":"remote","title":');
  const context = {
    home,
    deps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    metadata: new Map(),
    fileSessionMetadata: (_id, _file, meta) => ({ ...meta })
  };
  const ids = new Set(['local']);
  // Feed results back as the collector's metadata cache does, so a stale title would carry over.
  const titles = () => {
    const result = resolveSessionMetadata(ids, context);
    for (const [id, meta] of result) context.metadata.set(`claude:${id}`, meta);
    return Object.fromEntries([...result].map(([id, meta]) => [id, meta.title]));
  };

  const { readdirSync } = fs;
  const codeRoot = path.dirname(path.dirname(store));
  let visits = 0;
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === codeRoot) visits++;
    return readdirSync(target, ...args);
  });
  assert.deepEqual(titles(), { local: 'Transcript title' });
  assert.equal(visits, 0);
  ids.add('remote');
  assert.deepEqual(titles(), { remote: 'Desktop title', local: 'Transcript title' });

  // A rename in Desktop reaches an unchanged transcript; a removed session drops its title.
  desktop('local_a.json', { cliSessionId: 'remote', title: 'Renamed in Desktop' });
  assert.deepEqual(titles(), { remote: 'Renamed in Desktop', local: 'Transcript title' });
  fs.rmSync(path.join(store, 'local_a.json'));
  assert.deepEqual(titles(), { remote: undefined, local: 'Transcript title' });
});

test('a removed Desktop title also leaves anchored month and all-time rows on watch ticks', async (t) => {
  const { collectUsageOnce, localTodayKey } = require('../../src/shared/collector');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-desktop-anchor-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'native.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
  const store = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  const desktop = (title) => fs.writeFileSync(path.join(store, 'local_a.json'), JSON.stringify({ cliSessionId: 'native', title }));
  desktop('Desktop title');
  let captured;
  const options = {
    clients: 'claude', homeDir: home, projectsEnabled: false, historyEnabled: false,
    wslScanEnabled: false, osInfo: {},
    sessionMetadataDeps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    runTokscale: async () => ({ entries: [{ client: 'claude', sessionId: 'native', model: 'claude-opus', input: 10, output: 0, cost: 0 }] }),
    onAnchorComputed: (value) => { captured = value; }
  };
  const initial = await collectUsageOnce(options);
  const anchor = {
    dateKey: localTodayKey(), today: initial.today, month: initial.month, allTime: initial.allTime,
    todayPartitions: captured.todayPartitions, t3Titles: captured.t3Titles, catalogTitleSources: captured.catalogTitleSources
  };
  const watch = async () => {
    const summary = await collectUsageOnce({ ...options, todayOnlyAnchor: anchor });
    anchor.todayPartitions = captured.todayPartitions;
    anchor.todayT3Titles = captured.t3Titles;
    anchor.catalogTitleSources = captured.catalogTitleSources;
    return summary;
  };
  const titles = (summary) => ['today', 'month', 'allTime'].map((period) => summary[period].sessions['claude:native'].title || '');

  assert.deepEqual(titles(initial), ['Desktop title', 'Desktop title', 'Desktop title']);
  // The ledger entry must not be replayed as a T3 override over a Desktop rename.
  desktop('Renamed in Desktop');
  assert.deepEqual(titles(await watch()), ['Renamed in Desktop', 'Renamed in Desktop', 'Renamed in Desktop']);
  const readdirSync = fs.readdirSync;
  for (const dir of [path.dirname(path.dirname(store)), path.dirname(store), store]) {
    t.mock.method(fs, 'readdirSync', (target, ...args) => {
      if (target === dir) throw Object.assign(new Error('directory unavailable'), { code: 'EACCES' });
      return readdirSync(target, ...args);
    });
    try {
      assert.deepEqual(titles(await watch()), ['Renamed in Desktop', 'Renamed in Desktop', 'Renamed in Desktop']);
      assert.equal(captured.t3Titles['claude:native'], 'Renamed in Desktop');
    } finally { fs.readdirSync.mock.restore(); }
  }
  fs.rmSync(path.join(store, 'local_a.json'));
  fs.writeFileSync(path.join(store, 'local_unrelated.json'), '{');
  const full = await collectUsageOnce({ ...options, onProgress: () => {}, sessionMetadataFallback: anchor });
  assert.deepEqual(titles(full), ['', '', '']);
  assert.equal(captured.t3Titles['claude:native'], null);
  anchor.todayT3Titles = captured.t3Titles;
  assert.deepEqual(titles(await watch()), ['', '', '']);
  assert.deepEqual(titles(await watch()), ['', '', '']);
});

test('Desktop titles are also read from the Windows MSIX data root', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-desktop-msix-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = path.join(home, 'AppData', 'Local', 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'local_a.json'), JSON.stringify({ cliSessionId: 'msix', title: 'MSIX title' }));
  // Only the publisher-scoped `claude_*` directories hold Desktop state.
  const other = path.join(home, 'AppData', 'Local', 'Claude-Data', 'other', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'local_b.json'), JSON.stringify({ cliSessionId: 'other', title: 'Unrelated' }));

  assert.deepEqual(readDesktopSessionTitles(home, new Set(['msix', 'other'])).titles, new Map([['msix', 'MSIX title']]));
});

test('the MSIX data root follows LOCALAPPDATA except for a scoped home', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-desktop-localappdata-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const projects = path.join(home, '.claude', 'projects', 'p');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'msix.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
  // A relocated LocalAppData that is not `<home>/AppData/Local`.
  const localAppData = path.join(home, 'relocated-local');
  const store = path.join(localAppData, 'Claude-Data', 'claude_pzs8sxrjxfjjc', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'local_a.json'), JSON.stringify({ cliSessionId: 'msix', title: 'MSIX title' }));
  const title = (scopedHome, env = { LOCALAPPDATA: localAppData }) => resolveSessionMetadata(new Set(['msix']), {
    home, metadata: new Map(),
    deps: { scopedHome, env, claudeMetadataDeps: { cache: new Map() } },
    fileSessionMetadata: (_id, _file, meta) => ({ ...meta })
  }).get('msix').title;

  assert.equal(title(false), 'MSIX title');
  // A worker's env copy is case-sensitive, so another casing must still match.
  assert.equal(title(false, { LocalAppData: localAppData }), 'MSIX title');
  assert.equal(title(true), undefined);
});

test('a Desktop session file deleted after listing drops its title; other read errors keep it', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-desktop-race-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  const file = path.join(store, 'local_a.json');
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'session', title: 'Old title' }));
  const ids = new Set(['session']);
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('session'), 'Old title');

  // The file is still listed, but reading it fails between the two steps.
  const statSync = fs.statSync;
  const failWith = (code) => t.mock.method(fs, 'statSync', (target, ...rest) => {
    if (target === file) throw Object.assign(new Error(code), { code });
    return statSync(target, ...rest);
  });
  failWith('EIO');
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('session'), 'Old title');
  fs.statSync.mock.restore();
  failWith('ENOENT');
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('session'), undefined);
});

test('Desktop title read failures preserve the saved ledger on a cold collection', async (t) => {
  const { collectUsageOnce, localTodayKey } = require('../../src/shared/collector');
  for (const failure of ['root', 'account', 'org', 'msix-discovery', 'file', 'json', 'missing-store']) {
    await t.test(failure, async (t) => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-desktop-title-cold-'));
      t.after(() => fs.rmSync(home, { recursive: true, force: true }));
      const projects = path.join(home, '.claude', 'projects', 'p');
      fs.mkdirSync(projects, { recursive: true });
      fs.writeFileSync(path.join(projects, 'native.jsonl'), `${JSON.stringify({ type: 'user', message: { content: 'hi' } })}\n`);
      const msixData = path.join(home, 'AppData', 'Local', 'Claude-Data');
      const root = failure === 'msix-discovery'
        ? path.join(msixData, 'claude_publisher', 'claude-code-sessions')
        : path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions');
      const store = path.join(root, 'account', 'org');
      const file = path.join(store, 'local_a.json');
      if (failure !== 'missing-store') {
        fs.mkdirSync(store, { recursive: true });
        fs.writeFileSync(file, failure === 'json' ? '{' : JSON.stringify({ cliSessionId: 'native', title: 'Current title' }));
      }
      let captured;
      const ledger = { t3Titles: { 'claude:native': 'Saved Desktop title' }, catalogTitleSources: { 'claude:native': 'claude-desktop' } };
      const options = {
        clients: 'claude', homeDir: home, projectsEnabled: false, historyEnabled: false,
        wslScanEnabled: false, osInfo: {}, sessionMetadataFallback: ledger,
        sessionMetadataDeps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
        runTokscale: async () => ({ entries: [{ client: 'claude', sessionId: 'native', model: 'claude-opus', input: 10, output: 0, cost: 0 }] }),
        onAnchorComputed: (value) => { captured = value; }
      };
      const titles = summary => ['today', 'month', 'allTime'].map(period => summary[period].sessions['claude:native'].title || '');
      const blockedDir = { root, account: path.dirname(store), org: store, 'msix-discovery': msixData }[failure];
      if (blockedDir) {
        const readdirSync = fs.readdirSync;
        t.mock.method(fs, 'readdirSync', (target, ...args) => {
          if (target === blockedDir) throw Object.assign(new Error('directory unavailable'), { code: 'EACCES' });
          return readdirSync(target, ...args);
        });
      } else if (failure === 'file') {
        const readFileSync = fs.readFileSync;
        t.mock.method(fs, 'readFileSync', (target, ...args) => {
          if (target === file) throw Object.assign(new Error('file unavailable'), { code: 'EIO' });
          return readFileSync(target, ...args);
        });
      }
      const initial = await collectUsageOnce(options);
      assert.deepEqual(titles(initial), ['Saved Desktop title', 'Saved Desktop title', 'Saved Desktop title']);
      assert.equal(captured.t3Titles['claude:native'], 'Saved Desktop title');
      t.mock.restoreAll();
      const anchor = {
        dateKey: localTodayKey(), today: initial.today, month: initial.month, allTime: initial.allTime,
        todayPartitions: captured.todayPartitions, t3Titles: captured.t3Titles, catalogTitleSources: captured.catalogTitleSources
      };
      const watch = async () => {
        const summary = await collectUsageOnce({ ...options, sessionMetadataFallback: undefined, todayOnlyAnchor: anchor });
        anchor.todayPartitions = captured.todayPartitions;
        anchor.todayT3Titles = captured.t3Titles;
        anchor.catalogTitleSources = captured.catalogTitleSources;
        return summary;
      };
      fs.mkdirSync(store, { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'native', title: 'Recovered title' }));
      assert.deepEqual(titles(await watch()), ['Recovered title', 'Recovered title', 'Recovered title']);
      fs.rmSync(file);
      assert.deepEqual(titles(await watch()), ['', '', '']);
      assert.deepEqual(titles(await watch()), ['', '', '']);
    });
  }
});

test('MSIX discovery failures reuse cached roots without crossing scoped homes', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-desktop-msix-unavailable-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const msixData = path.join(home, 'AppData', 'Local', 'Claude-Data');
  const store = path.join(msixData, 'claude_publisher', 'claude-code-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  const file = path.join(store, 'local_a.json');
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'session', title: 'Cached title' }));
  const ids = new Set(['session']);
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('session'), 'Cached title');
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (target, ...args) => {
    if (target === msixData) throw Object.assign(new Error('discovery unavailable'), { code: 'EACCES' });
    return readdirSync(target, ...args);
  });
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('session'), 'Cached title');
  assert.equal(readDesktopSessionTitles(path.join(home, 'scoped'), ids).titles.size, 0);
  fs.readdirSync.mock.restore();
  fs.rmSync(file);
  assert.equal(readDesktopSessionTitles(home, ids).titles.has('session'), false);
});

test('Cowork Desktop metadata resolves titles and userSelectedFolders without a ~/.claude transcript', async (t) => {
  const { collectUsageOnce } = require('../../src/shared/collector');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-cowork-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const coworkStore = path.join(home, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions', 'account', 'org');
  fs.mkdirSync(coworkStore, { recursive: true });
  fs.writeFileSync(path.join(coworkStore, 'local_cw1.json'), JSON.stringify({
    cliSessionId: 'cowork-single',
    title: '  Audit API routes  ',
    cwd: '/Users/dev/.claude/cowork/outputs',
    userSelectedFolders: ['/Users/dev/work/my-service']
  }));
  fs.writeFileSync(path.join(coworkStore, 'local_cw2.json'), JSON.stringify({
    cliSessionId: 'cowork-multi',
    title: 'Cross-repo migration',
    cwd: '/Users/dev/.claude/cowork/outputs',
    userSelectedFolders: [
      '/Users/dev/.claude/cowork/outputs',
      '/Users/dev/work/frontend-app',
      '/Users/dev/work/backend-api',
      '/Users/dev/work/shared-types'
    ]
  }));

  const summary = await collectUsageOnce({
    clients: 'claude',
    homeDir: home,
    projectsEnabled: true,
    historyEnabled: false,
    wslScanEnabled: false,
    osInfo: {},
    sessionMetadataDeps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    runTokscale: async () => ({
      entries: [
        {
          client: 'claude',
          sessionId: 'cowork-single',
          model: 'claude-sonnet-4-6',
          input: 100,
          output: 20,
          cost: 0.01,
          workspaceKey: 'ws-outputs'
        },
        {
          client: 'claude',
          sessionId: 'cowork-multi',
          model: 'claude-sonnet-4-6',
          input: 50,
          output: 10,
          cost: 0.005,
          workspaceKey: 'ws-outputs'
        }
      ],
      workspaces: [
        { workspaceKey: 'ws-outputs', path: '/Users/dev/.claude/cowork/outputs', label: 'outputs' }
      ]
    })
  });

  const single = summary.today.sessions['claude:cowork-single'];
  assert.equal(single.title, 'Audit API routes');
  assert.equal(single.projectLabel, 'my-service');
  assert.ok(single.projectId);
  assert.doesNotMatch(JSON.stringify(single), /\/Users\/dev\/work\/my-service/);

  const multi = summary.today.sessions['claude:cowork-multi'];
  assert.equal(multi.title, 'Cross-repo migration');
  assert.equal(multi.projectLabel, 'frontend-app');
  assert.ok(multi.projectId);
  assert.doesNotMatch(JSON.stringify(multi), /\/Users\/dev\/work\/frontend-app/);
});

test('Claude-3p Desktop app root metadata is discovered alongside official Claude root', (t) => {
  const { readDesktopSessionMetadata } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-3p-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = path.join(home, 'AppData', 'Roaming', 'Claude-3p', 'local-agent-mode-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(path.join(store, 'local_3p.json'), JSON.stringify({
    cliSessionId: 'session-3p',
    title: 'Enterprise Cowork',
    userSelectedFolders: ['C:\\Projects\\alpha']
  }));

  const res = readDesktopSessionMetadata(home, new Set(['session-3p']));
  assert.equal(res.metadata.get('session-3p')?.title, 'Enterprise Cowork');
  assert.deepEqual(res.metadata.get('session-3p')?.userSelectedFolders, ['C:\\Projects\\alpha']);
});

test('Cowork metadata preserves real scan projects, treats oversized files as unavailable, and invalidates cleared titles independently', async (t) => {
  const { collectUsageOnce } = require('../../src/shared/collector');
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-cowork-edge-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const coworkStore = path.join(home, 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions', 'account', 'org');
  fs.mkdirSync(coworkStore, { recursive: true });
  const file = path.join(coworkStore, 'local_real.json');
  fs.writeFileSync(file, JSON.stringify({
    cliSessionId: 'real-proj',
    title: 'Initial title',
    userSelectedFolders: ['/Users/dev/work/other-folder']
  }));

  // 1. Real decoded scan project must not be overwritten by userSelectedFolders.
  const summary = await collectUsageOnce({
    clients: 'claude',
    homeDir: home,
    projectsEnabled: true,
    historyEnabled: false,
    wslScanEnabled: false,
    osInfo: {},
    sessionMetadataDeps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    runTokscale: async () => ({
      entries: [{
        client: 'claude',
        sessionId: 'real-proj',
        model: 'claude-sonnet-4-6',
        input: 10,
        output: 5,
        cost: 0.001,
        workspaceKey: 'ws-actual'
      }],
      workspaces: [{ workspaceKey: 'ws-actual', path: '/Users/dev/work/actual-repo', label: 'actual-repo' }]
    })
  });
  assert.equal(summary.today.sessions['claude:real-proj'].projectLabel, 'actual-repo');
  assert.equal(summary.today.sessions['claude:real-proj'].title, 'Initial title');

  // 2. Oversized file (> 2 MiB) preserves previous cached title and marks unavailable.
  const ids = new Set(['real-proj']);
  assert.equal(readDesktopSessionTitles(home, ids).titles.get('real-proj'), 'Initial title');
  const statSync = fs.statSync;
  t.mock.method(fs, 'statSync', (target, ...args) => {
    const res = statSync(target, ...args);
    if (target === file) return { ...res, size: 3 * 1024 * 1024, mtimeMs: res.mtimeMs + 1000 };
    return res;
  });
  const oversized = readDesktopSessionTitles(home, ids);
  assert.equal(oversized.titles.get('real-proj'), 'Initial title');
  assert.equal(oversized.unavailableSessionIds.has('real-proj'), true);
  fs.statSync.mock.restore();

  // 3. Clearing title while keeping userSelectedFolders still invalidates stale Desktop title.
  fs.writeFileSync(file, JSON.stringify({
    cliSessionId: 'real-proj',
    title: '',
    userSelectedFolders: ['/Users/dev/work/other-folder']
  }));
  let capturedAnchor;
  const cleared = await collectUsageOnce({
    clients: 'claude',
    homeDir: home,
    projectsEnabled: true,
    historyEnabled: false,
    wslScanEnabled: false,
    osInfo: {},
    sessionMetadataFallback: {
      t3Titles: { 'claude:real-proj': 'Initial title' },
      catalogTitleSources: { 'claude:real-proj': 'claude-desktop' }
    },
    sessionMetadataDeps: { scopedHome: true, claudeMetadataDeps: { cache: new Map() } },
    onAnchorComputed: (value) => { capturedAnchor = value; },
    runTokscale: async () => ({
      entries: [{
        client: 'claude',
        sessionId: 'real-proj',
        model: 'claude-sonnet-4-6',
        input: 10,
        output: 5,
        cost: 0.001,
        workspaceKey: 'ws-outputs'
      }],
      workspaces: [{ workspaceKey: 'ws-outputs', path: path.join(home, '.claude', 'cowork', 'outputs'), label: 'outputs' }]
    })
  });
  assert.equal(capturedAnchor?.t3Titles?.['claude:real-proj'], null);
  assert.equal(cleared.today.sessions['claude:real-proj'].title || '', '');
  assert.equal(cleared.today.sessions['claude:real-proj'].projectLabel, 'other-folder');
});

function coworkFixture(t, { transcript = false, progress = false, fallback } = {}) {
  const { collectUsageOnce, localTodayKey } = require('../../src/shared/collector');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-cowork-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = path.join(home, '.config', 'Claude', 'local-agent-mode-sessions', 'account', 'org');
  fs.mkdirSync(store, { recursive: true });
  if (transcript) {
    const dir = path.join(home, '.claude', 'projects', 'p');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'matched.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: 'Native' }) + '\n');
  }
  const file = path.join(store, 'local_other.json');
  const write = (folders, title = 'Desktop', cwd) => fs.writeFileSync(file,
    JSON.stringify({ cliSessionId: 'matched', title, cwd, userSelectedFolders: folders }));
  let anchor;
  let summary;
  const collect = async (workspace) => {
    summary = await collectUsageOnce({
      clients: 'claude', homeDir: home, projectsEnabled: true, historyEnabled: false,
      wslScanEnabled: false, osInfo: {}, sessionMetadataDeps: { scopedHome: true },
      onProgress: progress ? () => {} : undefined, sessionMetadataFallback: fallback,
      todayOnlyAnchor: anchor && { ...anchor, dateKey: localTodayKey(), today: summary.today, month: summary.month, allTime: summary.allTime },
      onAnchorComputed: value => { anchor = value; },
      runTokscale: async ({ flags }) => ({
        entries: [{ client: 'claude', sessionId: 'matched', model: 'claude-opus', input: 10, output: 5, cost: 0.01, workspaceKey: 'w' }],
        workspaces: workspace && !(progress && flags.includes('--today')) ? [{ workspaceKey: 'w', path: workspace }] : []
      })
    });
    return summary.today.sessions['claude:matched'];
  };
  return { home, file, write, collect, anchor: () => anchor, periods: () => [summary.today, summary.month, summary.allTime] };
}

test('Cowork clears an explicitly emptied selection without replaying the previous catalog project', async (t) => {
  const { file, write, collect, anchor, periods } = coworkFixture(t);
  write(['/work/alpha']);
  assert.equal((await collect()).projectLabel, 'alpha');
  fs.writeFileSync(file, '{}');
  assert.equal((await collect()).projectLabel, 'alpha');
  write('invalid');
  assert.equal((await collect()).projectLabel, 'alpha');
  write([]);
  const cleared = await collect();
  assert.equal(cleared.title, 'Desktop');
  for (const period of periods()) {
    assert.ok(!period.sessions['claude:matched'].projectId);
    assert.equal(period.totalTokens, 15);
  }
  for (const period of ['today', 'month', 'allTime']) {
    assert.ok(!anchor().catalogProjects[period]['claude:matched']);
  }
});

test('Cowork prefers Desktop over a transcript title and restores the transcript after removal', async (t) => {
  const { write, collect, anchor } = coworkFixture(t, { transcript: true });
  write(['/work/alpha']);
  assert.equal((await collect()).title, 'Desktop');
  write(['/work/alpha'], ' ');
  assert.equal((await collect()).title, 'Native');
  assert.equal(anchor().t3Titles['claude:matched'], null);
});

test('Cowork keeps user-selected folders named outputs', async (t) => {
  const { write, collect } = coworkFixture(t);
  write(['/work/outputs', '/work/beta']);
  assert.equal((await collect()).projectLabel, 'outputs');
});

test('Cowork preserves an unrelated decoded scan path named outputs', async (t) => {
  const { write, collect } = coworkFixture(t);
  write(['/work/beta']);
  assert.equal((await collect('/work/outputs')).projectLabel, 'outputs');
});

test('Cowork matches a session-specific outputs cwd without treating unrelated paths as internal', async (t) => {
  const { write, collect } = coworkFixture(t);
  const cwd = '/sessions/one/mnt/outputs';
  write([cwd, '/work/outputs', '/work/beta'], 'Desktop', cwd);
  const row = await collect(cwd);
  assert.equal(row.projectLabel, 'outputs');
  assert.equal(row.projectId, require('../../src/shared/sessionMetadata').projectIdentity('/work/outputs').projectId);
  assert.ok(!JSON.stringify(row).includes(cwd));
});

test('Cowork groups distinct sessions by their first valid project regardless of folder count', async (t) => {
  const { collectUsageOnce } = require('../../src/shared/collector');
  const { projectRollupFromSessions } = require('../../src/shared/usage');
  const { home, write } = coworkFixture(t);
  write(['/work/frontend']);
  const store = path.join(home, '.config', 'Claude', 'local-agent-mode-sessions', 'account', 'org');
  fs.writeFileSync(path.join(store, 'local_multi.json'), JSON.stringify({
    cliSessionId: 'multi', userSelectedFolders: ['/work/frontend', '/work/backend', '/work/shared']
  }));
  const { today } = await collectUsageOnce({
    clients: 'claude', homeDir: home, projectsEnabled: true, historyEnabled: false,
    wslScanEnabled: false, osInfo: {}, sessionMetadataDeps: { scopedHome: true },
    runTokscale: async () => ({
      entries: ['matched', 'multi'].map(sessionId => ({
        client: 'claude', sessionId, model: 'claude-opus', input: 10, output: 5, cost: 0.01
      }))
    })
  });
  assert.equal(today.sessions['claude:matched'].projectId, today.sessions['claude:multi'].projectId);
  const groups = Object.values(projectRollupFromSessions(today.sessions));
  assert.deepEqual(groups.map(p => [p.label, p.tokens, p.costUsd]), [['frontend', 30, 0.02]]);
});

test('Desktop picks up new files and edits while reusing unchanged JSON', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file, write } = coworkFixture(t);
  const lookup = id => readDesktopSessionTitles(home, new Set([id])).titles.get(id);
  write([], 'First');
  assert.equal(lookup('matched'), 'First');
  const read = t.mock.method(fs, 'readFileSync');
  assert.equal(lookup('matched'), 'First');
  assert.ok(!read.mock.calls.some(call => call.arguments[0] === file));
  write([], 'Renamed in place');
  assert.equal(lookup('matched'), 'Renamed in place');
  fs.writeFileSync(path.join(path.dirname(file), 'local_new.json'), JSON.stringify({ cliSessionId: 'new', title: 'Added' }));
  assert.equal(lookup('new'), 'Added');
});

test('Desktop retries incomplete identity records and follows a changed session ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, write } = coworkFixture(t);
  const file = path.join(home, '.config', 'Claude', 'local-agent-mode-sessions', 'account', 'org', 'local_other.json');
  const read = () => readDesktopSessionTitles(home, new Set(['matched', 'new']));
  fs.writeFileSync(file, '{');
  assert.ok(read().unavailableSessionIds.has('matched'));
  fs.writeFileSync(file, '{}');
  assert.equal(read().titles.size, 0);
  write(['/work/test']);
  assert.equal(read().titles.get('matched'), 'Desktop');
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'new', title: 'Relinked' }));
  const updated = read();
  assert.equal(updated.titles.get('new'), 'Relinked');
  assert.equal(updated.titles.has('matched'), false);
});

test('a non-Claude metadata pass never visits the Claude Desktop stores', (t) => {
  const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
  const { home, write } = coworkFixture(t);
  write(['/work/demo']);
  const visited = [];
  for (const name of ['readdirSync', 'statSync', 'readFileSync']) {
    const original = fs[name];
    t.mock.method(fs, name, (file, ...args) => {
      if (String(file).includes('Claude')) visited.push(file);
      return original(file, ...args);
    });
  }
  const row = { client: 'opencode', sessionId: 'other' };
  applySessionMetadata({ today: { sessions: { 'opencode:other': row } } }, home, {
    scopedHome: true, deferT3SessionParents: true,
    readOpencodeMeta: () => new Map([['other', { title: 'Other session' }]])
  });
  assert.equal(row.title, 'Other session');
  assert.deepEqual(visited, []);
});

test('Cowork progress preserves broader decoded projects with a transcript', async (t) => {
  const { write, collect, periods } = coworkFixture(t, { transcript: true, progress: true });
  write(['/work/selected']);
  await collect('/work/real');
  assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectLabel), ['selected', 'real', 'real']);
});

test('Cowork transcript selections propagate on watch ticks and revert to the internal scan on clear', async (t) => {
  const { write, collect, periods } = coworkFixture(t, { transcript: true });
  const cwd = '/sessions/one/mnt/outputs';
  for (const name of ['', 'alpha', 'beta', '']) {
    write(name ? ['/work/' + name] : [], 'Desktop', cwd);
    await collect(cwd);
    assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectLabel), Array(3).fill(name || 'outputs'));
  }
});

test('Cowork deletion clears the saved project independently of title', async (t) => {
  const { file, write, collect, periods } = coworkFixture(t);
  write(['/work/selected'], '');
  await collect();
  fs.unlinkSync(file);
  await collect();
  for (const period of periods()) assert.ok(!period.sessions['claude:matched'].projectId);
});

test('an unrelated lookup cannot revive a deleted Cowork record beside an incomplete file', async (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  for (const [store, later] of [
    ['local-agent-mode-sessions', false],
    ['claude-code-sessions', false],
    ['claude-code-sessions', true]
  ]) {
    const { home, file, write, collect } = coworkFixture(t);
    write(['/work/selected']);
    const dir = path.dirname(file).replace('local-agent-mode-sessions', store);
    fs.mkdirSync(dir, { recursive: true });
    const unknown = path.join(dir, 'local_unknown.json');
    if (!later) fs.writeFileSync(unknown, '{}');
    await collect();
    fs.unlinkSync(file);
    readDesktopSessionTitles(home, new Set(['other']));
    if (later) fs.writeFileSync(unknown, '{}');
    const row = await collect();
    assert.ok(!row.projectId);
    assert.notEqual(row.title, 'Desktop');
    write(['/work/restored']);
    assert.equal((await collect()).projectLabel, 'restored');
  }
});

test('Cowork skips relative selections and ignores ordinary Desktop Code folders', async (t) => {
  const { file, write, collect } = coworkFixture(t);
  write(['relative', '/work/real']);
  assert.equal((await collect()).projectLabel, 'real');
  const codeFile = file.replace('local-agent-mode-sessions', 'claude-code-sessions');
  fs.mkdirSync(path.dirname(codeFile), { recursive: true });
  fs.renameSync(file, codeFile);
  assert.ok(!(await collect()).projectId);
});

test('Cowork cold unreadable store keeps its saved title over a transcript', async (t) => {
  const first = coworkFixture(t, { transcript: true });
  first.write(['/work/selected']);
  await first.collect();
  const cold = coworkFixture(t, { transcript: true, fallback: first.anchor() });
  fs.writeFileSync(cold.file, '{');
  const row = await cold.collect();
  assert.equal(row.title, 'Desktop');
  assert.equal(row.projectLabel, 'selected');
});

test('a missing Cowork store clears saved metadata when Desktop is still available after restart', async (t) => {
  const first = coworkFixture(t, { transcript: true });
  first.write(['/work/selected']);
  await first.collect();
  const cold = coworkFixture(t, { transcript: true, fallback: first.anchor() });
  const app = path.join(cold.home, '.config', 'Claude');
  fs.renameSync(path.join(app, 'local-agent-mode-sessions'), path.join(app, 'claude-code-sessions'));
  const row = await cold.collect(path.join(cold.home, '.claude', 'cowork', 'outputs'));
  assert.equal(row.title, 'Native');
  assert.equal(row.projectLabel, 'outputs');
});

test('Desktop finds a new ID after atomic replacement without requesting the old ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file, write } = coworkFixture(t);
  write(['/work/demo']);
  const lookup = id => readDesktopSessionTitles(home, new Set([id])).titles.get(id);
  assert.equal(lookup('matched'), 'Desktop');
  fs.writeFileSync(file + '.tmp', JSON.stringify({ cliSessionId: 'replacement', title: 'New' }));
  fs.renameSync(file + '.tmp', file);
  fs.writeFileSync(path.join(path.dirname(file), 'local_added.json'), JSON.stringify({ cliSessionId: 'added' }));
  assert.equal(lookup('replacement'), 'New');
});

test('Cowork arriving after the scan replaces only its own internal workspace in retained periods', async (t) => {
  const { write, collect, periods } = coworkFixture(t);
  const cwd = '/sessions/one/mnt/outputs';
  await collect(cwd);
  write(['/work/alpha'], 'Matched', cwd);
  await collect(cwd);
  assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectLabel), ['alpha', 'alpha', 'alpha']);
});

test('a real Today workspace does not replace broader Cowork selections on watch ticks', async (t) => {
  const { write, collect, periods } = coworkFixture(t);
  write(['/work/alpha']);
  await collect();
  for (const name of ['alpha', 'beta']) {
    write(['/work/' + name]);
    await collect('/work/real');
    assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectLabel), ['real', name, name]);
  }
});

test('a cold Cowork read miss preserves the saved selection over default outputs', async (t) => {
  const first = coworkFixture(t);
  first.write(['/work/selected']);
  await first.collect();
  for (const record of ['{', '{}']) {
    const cold = coworkFixture(t, { fallback: first.anchor() });
    fs.writeFileSync(cold.file, record);
    const row = await cold.collect(path.join(cold.home, '.claude', 'cowork', 'outputs'));
    assert.equal(row.projectLabel, 'selected');
    assert.equal(row.title, 'Desktop');
    assert.equal(cold.anchor().catalogProjects.today['claude:matched'], row.projectId);
    assert.equal((await cold.collect()).projectLabel, 'selected');
    cold.write([]);
    assert.ok(!(await cold.collect()).projectId);
  }
});

test('a Code record does not replace a saved Cowork title while Cowork is unreadable', async (t) => {
  const first = coworkFixture(t, { transcript: true });
  first.write(['/work/selected']);
  await first.collect();
  for (const transcript of [true, false]) {
    const cold = coworkFixture(t, { transcript, fallback: first.anchor() });
    fs.writeFileSync(cold.file, '{');
    const code = cold.file.replace('local-agent-mode-sessions', 'claude-code-sessions');
    fs.mkdirSync(path.dirname(code), { recursive: true });
    fs.writeFileSync(code, JSON.stringify({ cliSessionId: 'matched', title: 'Code' }));
    assert.equal((await cold.collect()).title, 'Desktop');
    assert.equal(cold.anchor().catalogTitleSources['claude:matched'], 'claude-cowork');
    fs.unlinkSync(code);
    const row = await cold.collect();
    assert.deepEqual([row.title, row.projectLabel], ['Desktop', 'selected']);
  }
});

test('Today transcript recovery leaves retained Cowork selections editable and restores their scan on clear', async (t) => {
  const { home, write, collect, periods, anchor } = coworkFixture(t, { transcript: true });
  const cwd = '/sessions/one/mnt/outputs';
  write(['/work/alpha'], 'Desktop', cwd);
  await collect(cwd);
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'matched.jsonl'),
    JSON.stringify({ type: 'user', cwd: '/work/real', message: { content: 'hi' } }) + '\n');
  for (const name of ['beta', 'gamma', '']) {
    write(name ? ['/work/' + name] : [], 'Desktop', cwd);
    await collect();
    const rows = periods().map(p => p.sessions['claude:matched']);
    assert.deepEqual(rows.map(row => row.projectLabel), ['real', name || 'outputs', name || 'outputs']);
    assert.ok(!anchor().catalogProjects.today['claude:matched']);
    assert.equal(anchor().catalogProjects.month['claude:matched'], rows[1].projectId || undefined);
    assert.equal(anchor().catalogProjects.allTime['claude:matched'], rows[2].projectId || undefined);
  }
});

test('Desktop retries a torn atomic replacement after in-place repair under a new ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file, write } = coworkFixture(t);
  write(['/work/demo']);
  const lookup = id => readDesktopSessionTitles(home, new Set([id]));
  assert.equal(lookup('matched').titles.get('matched'), 'Desktop');
  fs.writeFileSync(file + '.tmp', '{');
  fs.renameSync(file + '.tmp', file);
  fs.writeFileSync(path.join(path.dirname(file), 'local_added.json'), JSON.stringify({ cliSessionId: 'added' }));
  assert.ok(lookup('new').unavailableSessionIds.has('new'));
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'new', title: 'Repaired' }));
  assert.equal(lookup('new').titles.get('new'), 'Repaired');
  assert.equal(lookup('matched').titles.has('matched'), false);
});

test('Desktop resolves all replaced files before choosing a duplicate session ID', (t) => {
  const { readDesktopSessionMetadata } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file } = coworkFixture(t);
  const account = path.dirname(path.dirname(file));
  fs.mkdirSync(path.join(account, 'other'));
  const dirs = fs.readdirSync(account).map(name => path.join(account, name));
  const lookup = id => readDesktopSessionMetadata(home, new Set([id])).metadata.get(id);
  for (const dir of dirs) {
    fs.writeFileSync(path.join(dir, 'local_one.json'), JSON.stringify({ cliSessionId: path.basename(dir) }));
    fs.utimesSync(dir, 1, 1);
  }
  lookup('org');
  for (const dir of dirs) {
    const target = path.join(dir, 'local_one.json');
    fs.writeFileSync(target + '.tmp', JSON.stringify({ cliSessionId: 'shared', title: dir, userSelectedFolders: [dir] }));
    fs.renameSync(target + '.tmp', target);
  }
  const entry = lookup('shared');
  assert.equal(entry.title, dirs.at(-1));
  assert.deepEqual(entry.userSelectedFolders, [dirs.at(-1)]);
});

test('a repaired Code record does not keep an unrelated saved Cowork title alive', async (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const first = coworkFixture(t);
  first.write(['/work/selected']);
  await first.collect();
  const { home, file, collect } = coworkFixture(t, { fallback: first.anchor() });
  const code = file.replace('local-agent-mode-sessions', 'claude-code-sessions');
  fs.mkdirSync(path.dirname(code), { recursive: true });
  fs.writeFileSync(code, JSON.stringify({ cliSessionId: 'matched', title: 'Code' }));
  const other = path.join(path.dirname(code), 'local_other_code.json');
  const read = () => readDesktopSessionTitles(home, new Set(['other']));
  fs.writeFileSync(other, JSON.stringify({ cliSessionId: 'other', title: 'Old' }));
  fs.utimesSync(path.dirname(code), 1, 1);
  assert.equal(read().titles.get('other'), 'Old');
  fs.writeFileSync(other, '{');
  assert.ok(read().unavailableSessionIds.has('other'));
  fs.writeFileSync(other, JSON.stringify({ cliSessionId: 'other', title: 'Repaired' }));
  assert.equal((await collect()).title, 'Code');
});

test('a Code title remains a fallback when Cowork supplies only a project', async (t) => {
  for (const transcript of [true, false]) {
    const { file, write, collect, anchor } = coworkFixture(t, { transcript });
    const code = file.replace('local-agent-mode-sessions', 'claude-code-sessions');
    fs.mkdirSync(path.dirname(code), { recursive: true });
    fs.writeFileSync(code, JSON.stringify({ cliSessionId: 'matched', title: 'Code' }));
    write(['/work/selected'], '');
    const row = await collect();
    assert.equal(row.title, transcript ? 'Native' : 'Code');
    assert.equal(row.projectLabel, 'selected');
    assert.equal(anchor().catalogTitleSources['claude:matched'], transcript ? undefined : 'claude-desktop');
  }
});

test('a Cowork project keeps a saved Code title through a cold read error but not a clear', async (t) => {
  const key = 'claude:matched';
  const fallback = { t3Titles: { [key]: 'Saved' }, catalogTitleSources: { [key]: 'claude-desktop' } };
  const { file, write, collect, anchor } = coworkFixture(t, { fallback });
  write(['/work/selected'], '');
  const code = file.replace('local-agent-mode-sessions', 'claude-code-sessions');
  fs.mkdirSync(path.dirname(code), { recursive: true });
  fs.writeFileSync(code, '{');
  const row = await collect();
  assert.deepEqual([row.title, row.projectLabel], ['Saved', 'selected']);
  assert.equal(anchor().t3Titles[key], 'Saved');
  fs.writeFileSync(path.join(path.dirname(code), 'local_other_broken.json'), '{');
  fs.writeFileSync(code, JSON.stringify({ cliSessionId: 'matched', title: '' }));
  assert.ok(!(await collect()).title);
  assert.equal(anchor().t3Titles[key], null);
});

test('Desktop misses discover in-place relinks without requesting the old ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file } = coworkFixture(t);
  const lookup = id => readDesktopSessionTitles(home, new Set([id])).titles.get(id);
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'a', title: 'Old' }));
  fs.utimesSync(path.dirname(file), 1, 1);
  assert.equal(lookup('a'), 'Old');
  fs.writeFileSync(file, JSON.stringify({ cliSessionId: 'b', title: 'Relinked' }));
  assert.equal(lookup('b'), 'Relinked');
  assert.equal(lookup('a'), undefined);
});

test('a repaired Desktop entry cannot hide a later replacement for the same ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  for (const known of [false, true]) {
    const { home, file } = coworkFixture(t);
    const dir = path.dirname(file);
    const lookup = id => readDesktopSessionTitles(home, new Set([id])).titles.get(id);
    for (const name of ['local_a.json', 'local_b.json']) fs.writeFileSync(path.join(dir, name), '{}');
    const [first, last] = fs.readdirSync(dir).map(name => path.join(dir, name));
    fs.writeFileSync(last, JSON.stringify({ cliSessionId: 'old', title: 'Old' }));
    if (known) fs.writeFileSync(first, JSON.stringify({ cliSessionId: 'new', title: 'Initial' }));
    fs.utimesSync(dir, 1, 1);
    assert.equal(lookup('old'), 'Old');
    if (known) {
      fs.writeFileSync(first, '{');
      assert.equal(lookup('new'), 'Initial');
    }
    fs.writeFileSync(first, JSON.stringify({ cliSessionId: 'new', title: 'Repaired' }));
    fs.writeFileSync(last + '.tmp', JSON.stringify({ cliSessionId: 'new', title: 'Replacement' }));
    fs.renameSync(last + '.tmp', last);
    assert.equal(lookup('new'), 'Replacement');
  }
});

test('a replacement can become the last match for an existing Desktop ID', (t) => {
  const { readDesktopSessionTitles } = require('../../src/shared/providers/claude/desktopSessionTitles');
  const { home, file, write } = coworkFixture(t);
  write([], 'First');
  const dir = path.dirname(file);
  fs.writeFileSync(path.join(dir, 'local_second.json'), '{}');
  const [first, last] = fs.readdirSync(dir).map(name => path.join(dir, name));
  fs.writeFileSync(first, JSON.stringify({ cliSessionId: 'a', title: 'Earlier' }));
  fs.writeFileSync(last, JSON.stringify({ cliSessionId: 'b', title: 'Other' }));
  fs.utimesSync(dir, 1, 1);
  const title = () => readDesktopSessionTitles(home, new Set(['a'])).titles.get('a');
  assert.equal(title(), 'Earlier');
  fs.writeFileSync(last + '.tmp', JSON.stringify({ cliSessionId: 'a', title: 'Later' }));
  fs.renameSync(last + '.tmp', last);
  assert.equal(title(), 'Later');
});

test('clearing the last matching Code title does not revive an older duplicate', async (t) => {
  const { file, collect } = coworkFixture(t);
  const dir = path.dirname(file.replace('local-agent-mode-sessions', 'claude-code-sessions'));
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, title) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ cliSessionId: 'matched', title }));
  for (const name of ['local_a.json', 'local_b.json']) write(name, 'Earlier');
  const last = fs.readdirSync(dir).at(-1);
  write(last, 'Later');
  assert.equal((await collect()).title, 'Later');
  write(last, '');
  assert.ok(!(await collect()).title);
});

test('a regular file cannot confirm Desktop availability after restart', async (t) => {
  const first = coworkFixture(t);
  first.write(['/work/selected']);
  await first.collect();
  const cold = coworkFixture(t, { transcript: true, fallback: first.anchor() });
  const app = path.join(cold.home, '.config', 'Claude');
  fs.rmSync(path.join(app, 'local-agent-mode-sessions'), { recursive: true });
  fs.writeFileSync(path.join(app, 'claude-code-sessions'), '');
  const row = await cold.collect();
  assert.deepEqual([row.title, row.projectLabel], ['Desktop', 'selected']);
});

test('a cleared Cowork selection restores the retained output ID independently of Today', async (t) => {
  const { home, write, collect, periods } = coworkFixture(t, { transcript: true });
  const old = '/sessions/old/outputs';
  const current = '/sessions/new/outputs';
  write(['/work/selected'], 'Desktop', old);
  await collect(old);
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'matched.jsonl'),
    JSON.stringify({ type: 'user', cwd: current, message: { content: 'hi' } }) + '\n');
  write([], 'Desktop', current);
  await collect();
  const { projectIdentity } = require('../../src/shared/sessionMetadata');
  assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectId),
    [current, old, old].map(cwd => projectIdentity(cwd).projectId));
});

test('cleared retained Cowork rows stay empty on repeated Today-only ticks', async (t) => {
  const { home, write, collect, periods } = coworkFixture(t, { transcript: true });
  write(['/work/selected']);
  await collect();
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', 'matched.jsonl'),
    JSON.stringify({ type: 'user', cwd: '/work/real', message: { content: 'hi' } }) + '\n');
  write([]);
  for (let tick = 0; tick < 2; tick++) {
    await collect();
    assert.deepEqual(periods().map(p => p.sessions['claude:matched'].projectLabel || ''), ['real', '', '']);
  }
});

test('Claude session titles resolve from custom scan paths but not for scoped homes', (t) => {
  const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-claude-extra-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = 'team-session-1';
  const dir = path.join(home, '.claude-team', 'projects', '-team-project');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'ai-title', aiTitle: 'Team title' })}\n`);
  const run = (deps) => {
    const periods = { allTime: { sessions: { [`claude:${id}`]: { client: 'claude', sessionId: id, totalTokens: 1 } } } };
    applySessionMetadata(periods, home, {
      env: {},
      readT3Meta: () => new Map(),
      resolveProjects: false,
      customScanPaths: { claude: [path.join(home, '.claude-team')] },
      ...deps
    });
    return periods.allTime.sessions[`claude:${id}`].title;
  };

  assert.equal(run({}), 'Team title');
  assert.ok(!run({ scopedHome: true }));
});

test('Kettu Claude titles and details use the agent transcript roots only on the host', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const { resolveSessionFile } = require('../../src/shared/sessionFiles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-kettu-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agent = path.join(home, '.kettu', 'agents', 'claude-code~one');
  const ids = new Set(['project', 'transcript']);
  for (const id of ids) {
    const dir = id === 'project' ? path.join(agent, 'projects', 'workspace') : path.join(agent, 'transcripts');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'custom-title', customTitle: id }) + '\n');
  }
  const read = (deps) => resolveSessionMetadata(ids, {
    home, deps: { env: {}, ...deps }, metadata: new Map(), fileSessionMetadata: () => ({})
  });
  assert.deepEqual([...read({}).values()].map(row => row.title).sort(), [...ids]);
  assert.equal(read({ kettuPaths: {} }).size, 0);
  assert.equal(read({ scopedHome: true }).size, 0);
  for (const id of ids) {
    assert.ok(resolveSessionFile('claude', id, home, { env: {} }));
    assert.equal(resolveSessionFile('claude', id, home, { env: {}, useEnvRoots: false }), '');
  }
});

test('Claude titles and details narrow custom and inherited Kettu profile aliases to scanned trees', (t) => {
  const { discoverKettuSources } = require('../../src/shared/kettuPaths');
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const { resolveSessionFile } = require('../../src/shared/sessionFiles');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-alias-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const profile = path.join(home, '.kettu', 'agents', 'claude-code~one');
  const alias = path.join(home, 'alias');
  const write = (dir, id) => {
    const file = path.join(profile, dir, id + '.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: 'custom-title', customTitle: dir }) + '\n');
    return file;
  };
  write('a-stale', 'session');
  write('a-stale', 'unscanned');
  const counted = write('transcripts', 'session');
  fs.symlinkSync(profile, alias, 'junction');
  const kettuPaths = discoverKettuSources('claude', { homeDir: home, env: {} }).paths;
  for (const deps of [
    { env: {}, customScanPaths: { claude: [alias] }, kettuPaths },
    { env: { TOKSCALE_EXTRA_DIRS: 'claude:' + alias } }
  ]) {
    const titles = resolveSessionMetadata(new Set(['session', 'unscanned']), {
      home, deps, metadata: new Map(), fileSessionMetadata: () => ({})
    });
    assert.deepEqual([titles.get('session')?.title, resolveSessionFile('claude', 'session', home, deps)],
      ['transcripts', counted]);
    assert.equal(titles.has('unscanned'), false);
    assert.equal(resolveSessionFile('claude', 'unscanned', home, deps), '');
  }
});

test('Claude metadata and detail select the same extra-root transcript in a batch with a miss', (t) => {
  const { resolveSessionMetadata } = require('../../src/shared/providers/claude/sessionMetadata');
  const { resolveSessionFile } = require('../../src/shared/sessionFiles');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-duplicate-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const extra = path.join(home, '.claude-team', 'projects');
  const id = 'team-id';
  for (const title of ['First project', 'Second project']) {
    const dir = path.join(extra, title);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'custom-title', customTitle: title }) + '\n');
  }
  const deps = { env: {}, customScanPaths: { claude: [extra] }, claudeMetadataDeps: { cache: new Map() } };
  const detailFile = resolveSessionFile('claude', id, home, deps);
  const titles = resolveSessionMetadata(new Set([id, 'missing-id']), {
    home, deps, metadata: new Map(), fileSessionMetadata: () => ({})
  });
  assert.equal(titles.get(id).title, path.basename(path.dirname(detailFile)));
  assert.equal(titles.has('missing-id'), false);
});

test('large cold Claude transcripts resolve metadata from the tail and backward title scan', (t) => {
  const { readSessionPromptCache, readSessionTurnEnded } = require('../../src/shared/providers/claude/sessionMetadata');
  const noiseLine = JSON.stringify({ type: 'progress', payload: 'p'.repeat(16 * 1024) });
  const padBlock = `${Array.from({ length: 160 }, () => noiseLine).join('\n')}\n`; // ~2.6 MiB
  const assistant = (id, ts, stopReason, model, effort, inputTokens) => JSON.stringify({
    type: 'assistant',
    timestamp: ts,
    effort,
    message: {
      id,
      model,
      stop_reason: stopReason,
      usage: {
        input_tokens: inputTokens,
        cache_creation_input_tokens: 1000,
        cache_read_input_tokens: 5000,
        cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 }
      }
    }
  });

  // 1) custom-title in the tail skips scanning the 2.6 MiB prefix completely.
  const tailCustom = fixture([]);
  t.after(() => fs.rmSync(tailCustom.dir, { recursive: true, force: true }));
  fs.writeFileSync(tailCustom.file, [
    JSON.stringify({ type: 'custom-title', customTitle: 'Earlier title' }),
    padBlock.trimEnd(),
    assistant('msg_1', '2026-07-01T10:00:00.000Z', 'tool_use', 'claude-sonnet-4-5', 'medium', 1000),
    JSON.stringify({ type: 'custom-title', customTitle: 'Newest tail title' }),
    assistant('msg_2', '2026-07-01T10:01:00.000Z', 'end_turn', 'claude-opus-5', 'high', 2500)
  ].join('\n') + '\n');
  let bytesRead = 0;
  const measuredFs = {
    ...fs,
    readSync(...args) {
      const count = fs.readSync(...args);
      bytesRead += count;
      return count;
    }
  };
  const cache1 = new Map();
  assert.equal(readSessionTitle(tailCustom.file, { cache: cache1, fs: measuredFs }), 'Newest tail title');
  assert.ok(bytesRead < fs.statSync(tailCustom.file).size * 0.6, `expected tail-only read, read ${bytesRead} bytes`);
  assert.equal(readSessionTurnEnded(tailCustom.file, { cache: cache1 }), true);
  assert.deepEqual(readSessionContext(tailCustom.file, { cache: cache1 }), { contextTokens: 8500, contextWindow: 1_000_000 });
  assert.deepEqual(readSessionPromptCache(tailCustom.file, { cache: cache1 }), { observedAt: '2026-07-01T10:01:00.000Z', ttlSeconds: 300 });
  assert.equal(cache1.get(tailCustom.file).latestModel, 'claude-opus-5');
  assert.equal(cache1.get(tailCustom.file).reasoningEffort, 'high');

  // Append-only resume after a large cold scan reads only appended bytes.
  const followUp = `${JSON.stringify({ type: 'user', message: { content: 'continue' } })}\n`;
  fs.appendFileSync(tailCustom.file, followUp);
  bytesRead = 0;
  assert.equal(readSessionTurnEnded(tailCustom.file, { cache: cache1, fs: measuredFs }), false);
  assert.equal(bytesRead, Buffer.byteLength(followUp));

  // 2) custom-title in the prefix still overrides a newer ai-title in the tail,
  // even when the custom-title marker genuinely straddles a backward-scan chunk boundary.
  const prefixCustom = fixture([]);
  t.after(() => fs.rmSync(prefixCustom.dir, { recursive: true, force: true }));
  const customLine = `${JSON.stringify({ type: 'custom-title', customTitle: 'Prefix custom wins' })}\n`;
  const markerInLine = Buffer.from(customLine).indexOf('custom-title');
  const suffixLines = [
    JSON.stringify({ type: 'progress', note: 'mentions custom-title in unrelated text' }),
    padBlock.trimEnd(),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Tail AI title' }),
    assistant('msg_a', '2026-07-01T11:00:00.000Z', 'tool_use', 'claude-opus-5', 'low', 100),
    assistant('msg_b', '2026-07-01T11:01:00.000Z', 'end_turn', 'claude-opus-5', 'medium', 200)
  ].join('\n') + '\n';
  const backwardStep = TITLE_READ_CHUNK_BYTES - 64; // TITLE_READ_CHUNK_BYTES - TITLE_MARKER_OVERLAP_BYTES
  // Size the leading pad so the `custom-title` marker crosses the exact backward grid
  // `alignedStart - k * backwardStep`.
  const probeTailBytes = Buffer.byteLength(suffixLines);
  const probeBuf = Buffer.from(suffixLines);
  const tailBudget = 1024 * 1024;
  const alignedInSuffix = probeBuf.indexOf(0x0a, probeTailBytes - tailBudget) + 1;
  const distFromLineEndToAligned = alignedInSuffix;
  const distFromMarkerToAligned = (Buffer.byteLength(customLine) - markerInLine) + distFromLineEndToAligned;
  const k = Math.ceil(distFromMarkerToAligned / backwardStep);
  const extraAfterCustom = k * backwardStep - distFromMarkerToAligned + 6; // place boundary 6 bytes into `custom-title`
  const spacer = `${JSON.stringify({ type: 'progress', s: 's'.repeat(Math.max(1, extraAfterCustom - 30)) })}\n`;
  const exactAdjust = k * backwardStep - ((Buffer.byteLength(customLine) - markerInLine) + Buffer.byteLength(spacer) + alignedInSuffix) + 6;
  const spacerAdjusted = exactAdjust >= 0
    ? `${JSON.stringify({ type: 'progress', s: 's'.repeat(Math.max(1, extraAfterCustom - 30 + exactAdjust)) })}\n`
    : spacer;
  const leadPad = `${JSON.stringify({ type: 'progress', pad: 'a'.repeat(1024) })}\n`;
  const fullPrefixDoc = leadPad + customLine + spacerAdjusted + suffixLines;
  fs.writeFileSync(prefixCustom.file, fullPrefixDoc);
  // Sanity-check that the marker truly straddles a backward chunk boundary.
  const fullBuf = Buffer.from(fullPrefixDoc);
  const actualAligned = fullBuf.indexOf(0x0a, fullBuf.length - tailBudget) + 1;
  const actualMarker = Buffer.byteLength(leadPad) + markerInLine;
  const gridOffset = (actualAligned - actualMarker) % backwardStep;
  assert.ok(gridOffset > 0 && gridOffset < 'custom-title'.length, `expected marker to straddle backward grid, got offset=${gridOffset}`);
  const cache2 = new Map();
  assert.equal(readSessionTitle(prefixCustom.file, { cache: cache2 }), 'Prefix custom wins');
  assert.equal(cache2.get(prefixCustom.file).aiTitle, 'Tail AI title');
  assert.equal(cache2.get(prefixCustom.file).reasoningEffort, 'medium');

  // 3) Oversized (70 KiB) newline-terminated custom-title in the prefix is still preserved,
  // and many unrelated lines mentioning "custom-title" reuse the scanned chunk without extra reads.
  const bigTitle = fixture([]);
  t.after(() => fs.rmSync(bigTitle.dir, { recursive: true, force: true }));
  const hugeCustomLine = JSON.stringify({ type: 'custom-title', customTitle: 'Big custom title', pad: 'x'.repeat(70 * 1024) });
  const noisyMentions = Array.from({ length: 2000 }, () => JSON.stringify({ type: 'progress', note: 'mentions custom-title in unrelated text' })).join('\n');
  fs.writeFileSync(bigTitle.file, [
    hugeCustomLine,
    noisyMentions,
    padBlock.trimEnd(),
    JSON.stringify({ type: 'ai-title', aiTitle: 'Tail AI' }),
    assistant('msg_c', '2026-07-01T11:10:00.000Z', 'tool_use', 'claude-opus-5', 'low', 100),
    assistant('msg_d', '2026-07-01T11:11:00.000Z', 'end_turn', 'claude-opus-5', 'high', 200)
  ].join('\n') + '\n');
  bytesRead = 0;
  const cacheBig = new Map();
  assert.equal(readSessionTitle(bigTitle.file, { cache: cacheBig, fs: measuredFs }), 'Big custom title');
  assert.ok(bytesRead < fs.statSync(bigTitle.file).size * 1.5, `expected bounded chunk reads without per-line re-reads, read ${bytesRead} bytes`);

  // 4) A large array-content user record starting with text and ending with tool_result
  // that splits across a tail chunk boundary falls back cleanly instead of misclassifying as a prompt.
  const splitTool = fixture([]);
  t.after(() => fs.rmSync(splitTool.dir, { recursive: true, force: true }));
  const longUserWithToolResult = JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 't'.repeat(200 * 1024) },
        { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }
      ]
    }
  });
  fs.writeFileSync(splitTool.file, [
    padBlock.trimEnd(),
    assistant('msg_t1', '2026-07-01T12:00:00.000Z', 'tool_use', 'claude-opus-5', 'medium', 100),
    assistant('msg_t2', '2026-07-01T12:01:00.000Z', 'end_turn', 'claude-opus-5', 'high', 200),
    longUserWithToolResult
  ].join('\n') + '\n');
  const cacheSplit = new Map();
  assert.equal(readSessionTurnEnded(splitTool.file, { cache: cacheSplit }), true);
  assert.equal(cacheSplit.get(splitTool.file).reasoningEffort, 'high');

  // 5) When the tail has no assistant evidence (e.g. >1 MiB of trailing noise),
  // widening/fallback still recovers earlier metadata accurately.
  const fallback = fixture([]);
  t.after(() => fs.rmSync(fallback.dir, { recursive: true, force: true }));
  fs.writeFileSync(fallback.file, [
    JSON.stringify({ type: 'ai-title', aiTitle: 'Early AI title' }),
    assistant('msg_old', '2026-07-01T09:00:00.000Z', 'end_turn', 'claude-sonnet-4-5', 'high', 500),
    padBlock.trimEnd()
  ].join('\n') + '\n');
  const cache3 = new Map();
  assert.equal(readSessionTitle(fallback.file, { cache: cache3 }), 'Early AI title');
  assert.equal(readSessionTurnEnded(fallback.file, { cache: cache3 }), true);
  assert.equal(cache3.get(fallback.file).latestModel, 'claude-sonnet-4-5');
  assert.equal(cache3.get(fallback.file).reasoningEffort, 'high');
});
