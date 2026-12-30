'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { applySessionMetadata } = require('../../src/shared/sessionMetadata');
const { readSessionMetadata } = require('../../src/shared/providers/codebuddy/sessionMetadata');
const { RUNNING_WINDOW_MS, sessionActivityState } = require('../../src/shared/sessionLive');

const PARENT = '104ae982fbaa4e6383d9e0843b145ced';
const SUB = '01a13466-8201-7275-95ad-04d2f3520e7e';
const ROOTS = [['workbuddy', '.workbuddy'], ['workbuddy', '.workbuddy-ai'], ['codebuddy', '.codebuddy']];

const prompt = (text = 'go') => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
const assistant = (status = 'completed') => ({ type: 'message', role: 'assistant', status, content: [{ type: 'output_text', text: 'ok' }] });
const reasoning = { type: 'reasoning', rawContent: [{ type: 'reasoning_text', text: 'hm' }] };
const call = { type: 'function_call', name: 'Bash', callId: 'c1', arguments: '{}' };
const callResult = { type: 'function_call_result', name: 'Bash', callId: 'c1', status: 'completed', output: { type: 'text', text: 'x' } };
const terminal = (stopReason) => ({ type: 'acp-terminal-state', stopReason });

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-activity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const jsonl = (records, sessionId = SUB) => records.map((record) => `${JSON.stringify({ sessionId, ...record })}\n`).join('');

function writeSubagent(home, rootName, records, { agent = 'agent-a1', sessionId = SUB } = {}) {
  const dir = path.join(home, rootName, 'projects', 'c-demo', PARENT, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${agent}.jsonl`);
  // The leading record names the agent, not the session.
  fs.writeFileSync(file, jsonl([{ type: 'session-meta', sessionId: agent }, ...records], sessionId));
  return file;
}

// One harness per device: the header and transcript caches outlive a tick, the
// periods are the scan's fresh rows.
function harness(home, client = 'workbuddy') {
  const opened = [];
  let walks = 0;
  const countingFs = {
    ...fs,
    readdirSync: (...args) => { walks += 1; return fs.readdirSync(...args); },
    openSync: (file, ...args) => { opened.push(path.basename(file)); return fs.openSync(file, ...args); }
  };
  const deps = {
    codebuddyExtensionDataRoots: [],
    codebuddyMetadataDeps: { cache: new Map() },
    codebuddySubagentDeps: { cache: new Map(), fs: countingFs }
  };
  return {
    opened,
    walks: () => walks,
    tick({ ageMs = 1000, period = 'today', includeParent = false, turnEnded } = {}) {
      const now = Date.now();
      const key = `${client}:${SUB}`;
      const row = { client, sessionId: SUB, lastUsedAt: new Date(now - ageMs).toISOString(), ...(turnEnded === undefined ? {} : { turnEnded }) };
      const periods = { today: { sessions: {} }, month: { sessions: {} }, allTime: { sessions: {} } };
      periods[period].sessions[key] = row;
      if (includeParent) periods.month.sessions[`${client}:${PARENT}`] = { client, sessionId: PARENT };
      applySessionMetadata(periods, home, { ...deps, now });
      return { row, state: sessionActivityState(row, now) };
    }
  };
}

const turnEnded = (t, records) => {
  const file = path.join(tmpDir(t), 'session.jsonl');
  fs.writeFileSync(file, jsonl(records));
  return readSessionMetadata(file, { cache: new Map() }).turnEnded;
};

test('a multi-step turn stays open through every step and ends with the turn', (t) => {
  const steps = [
    [prompt(), undefined],
    [reasoning, false],
    // Nothing yet tells this apart from a final answer; the next record does.
    [assistant(), true],
    [call, false],
    [callResult, false],
    [reasoning, false],
    [assistant(), true],
    [terminal('end_turn'), true]
  ];
  const seen = [];
  for (const [record, expected] of steps) {
    seen.push(record);
    assert.equal(turnEnded(t, seen), expected, `after ${seen.length} records`);
  }
});

test('each step type alone reopens a turn after an intermediate message', (t) => {
  for (const step of [reasoning, call, callResult]) {
    assert.equal(turnEnded(t, [prompt(), assistant(), step]), false, step.type);
  }
});

test('a simple or multi-step turn without a terminal record ends on its final message', (t) => {
  assert.equal(turnEnded(t, [prompt(), assistant()]), true);
  assert.equal(turnEnded(t, [prompt(), reasoning, assistant(), call, callResult, assistant()]), true);
  assert.equal(turnEnded(t, [prompt(), assistant(), { type: 'turn-metrics', durationMs: 1 }, { type: 'ai-title', aiTitle: 'x' }]), true);
  assert.equal(turnEnded(t, [prompt(), assistant(), call, callResult, assistant('incomplete')]), false);
});

test('every terminal stop reason ends the turn, whatever came before it', (t) => {
  for (const reason of ['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'error', undefined]) {
    assert.equal(turnEnded(t, [prompt(), assistant(), call, terminal(reason)]), true, String(reason));
    assert.equal(turnEnded(t, [assistant(), prompt(), terminal(reason)]), true, `prompt then ${reason}`);
    assert.equal(turnEnded(t, [prompt(), assistant('incomplete'), terminal(reason)]), true, `incomplete then ${reason}`);
  }
  // A cancelled call can still record its result afterwards.
  assert.equal(turnEnded(t, [prompt(), call, terminal('cancelled'), callResult]), true);
});

test('a new turn reopens a session its terminal record had ended', (t) => {
  const ended = [prompt(), assistant(), terminal('end_turn')];
  assert.equal(turnEnded(t, [...ended, prompt('more')]), false);
  // A turn started by the harness has no user prompt, only its steps.
  assert.equal(turnEnded(t, [...ended, reasoning]), false);
  assert.equal(turnEnded(t, [...ended, call]), false);
  assert.equal(turnEnded(t, [...ended, prompt('more'), call, callResult, assistant(), terminal('end_turn')]), true);
});

for (const [client, rootName] of ROOTS) {
  test(`a finished ${rootName} sub-agent ends promptly and a resumed one runs again`, (t) => {
    const home = tmpDir(t);
    const file = writeSubagent(home, rootName, [prompt(), reasoning, call]);
    const { tick } = harness(home, client);
    assert.deepEqual([tick().row.turnEnded, tick().state], [false, 'running']);

    fs.appendFileSync(file, jsonl([callResult, assistant()]));
    assert.deepEqual([tick().row.turnEnded, tick().state], [true, 'ended']);

    fs.appendFileSync(file, jsonl([prompt('again')]));
    // The row still carries the completion an earlier tick wrote.
    const resumed = tick({ turnEnded: true });
    assert.deepEqual([resumed.row.turnEnded, resumed.state], [false, 'running']);
  });
}

test('a sub-agent contributes its turn state only', (t) => {
  const home = tmpDir(t);
  writeSubagent(home, '.workbuddy', [{ ...prompt(), cwd: '/demo', timestamp: Date.now() }, assistant()]);
  const { row } = harness(home).tick({ ageMs: 60_000 });
  assert.deepEqual(Object.keys(row).sort(), ['client', 'lastUsedAt', 'sessionId', 'turnEnded']);
  assert.ok(Date.now() - Date.parse(row.lastUsedAt) >= 60_000);
});

test('idle and non-Today sessions never look for a sub-agent transcript', (t) => {
  const home = tmpDir(t);
  writeSubagent(home, '.workbuddy', [prompt(), assistant()]);
  const { tick, opened, walks } = harness(home);
  assert.equal(tick({ ageMs: RUNNING_WINDOW_MS + 1000 }).row.turnEnded, undefined);
  assert.equal(tick({ period: 'month' }).row.turnEnded, undefined);
  assert.deepEqual([opened, walks()], [[], 0]);
});

test('old transcripts are not opened and a located one is not searched for again', (t) => {
  const home = tmpDir(t);
  const old = new Date(Date.now() - RUNNING_WINDOW_MS - 60_000);
  for (let index = 0; index < 5; index += 1) {
    fs.utimesSync(writeSubagent(home, '.workbuddy', [prompt()], { agent: `agent-0-old${index}`, sessionId: `old-${index}` }), old, old);
  }
  const file = writeSubagent(home, '.workbuddy', [prompt(), call]);
  const { tick, opened, walks } = harness(home);
  assert.equal(tick().row.turnEnded, false);
  assert.deepEqual(opened, ['agent-a1.jsonl']);
  const firstWalks = walks();

  fs.appendFileSync(file, jsonl([callResult, assistant()]));
  assert.equal(tick().row.turnEnded, true);
  assert.deepEqual([opened, walks()], [['agent-a1.jsonl'], firstWalks]);
});

test('a sub-agent located in the second root does not walk the first one again', (t) => {
  const home = tmpDir(t);
  writeSubagent(home, '.workbuddy', [prompt()], { agent: 'agent-other', sessionId: 'other' });
  const file = writeSubagent(home, '.workbuddy-ai', [prompt(), call]);
  const { tick, walks } = harness(home);
  assert.equal(tick().row.turnEnded, false);
  const firstWalks = walks();
  assert.ok(firstWalks > 0);

  fs.appendFileSync(file, jsonl([callResult, assistant()]));
  assert.equal(tick().row.turnEnded, true);
  assert.equal(walks(), firstWalks);
});

test('a located transcript that has gone quiet still states its turn', (t) => {
  const home = tmpDir(t);
  const file = writeSubagent(home, '.workbuddy', [prompt(), assistant()]);
  const { tick } = harness(home);
  assert.equal(tick().state, 'ended');
  const old = new Date(Date.now() - RUNNING_WINDOW_MS - 1000);
  fs.utimesSync(file, old, old);
  assert.equal(tick().state, 'ended');
});

test('a changed transcript that cannot be read keeps its title but not its completion', (t) => {
  const file = path.join(tmpDir(t), 'session.jsonl');
  fs.writeFileSync(file, jsonl([{ type: 'ai-title', aiTitle: 'named' }, prompt(), assistant()]));
  const cache = new Map();
  let blocked = false;
  const read = () => readSessionMetadata(file, {
    cache,
    fs: { ...fs, openSync: (...args) => { if (blocked) throw new Error('EBUSY'); return fs.openSync(...args); } }
  });
  assert.deepEqual(read(), { title: 'named', turnEnded: true });

  blocked = true;
  assert.deepEqual(read(), { title: 'named', turnEnded: true }, 'an unchanged file needs no read');
  fs.appendFileSync(file, jsonl([prompt('again')]));
  assert.deepEqual(read(), { title: 'named', turnEnded: undefined });

  blocked = false;
  assert.deepEqual(read(), { title: 'named', turnEnded: false });
});

test('another recent sub-agent is read once however long a session stays unresolved', (t) => {
  const home = tmpDir(t);
  writeSubagent(home, '.workbuddy', [prompt()], { agent: 'agent-other', sessionId: 'other' });
  const { tick, opened } = harness(home);
  assert.equal(tick().row.turnEnded, undefined);
  assert.equal(tick().row.turnEnded, undefined);
  assert.deepEqual(opened, ['agent-other.jsonl']);
});

test('unreadable, unnamed and missing transcripts leave the activity estimate in charge', (t) => {
  const home = tmpDir(t);
  assert.equal(harness(home).tick().state, 'running');

  // The writer has created the file but no record states a session id yet.
  const file = writeSubagent(home, '.workbuddy', []);
  const { tick } = harness(home);
  assert.equal(tick().row.turnEnded, undefined);
  fs.appendFileSync(file, jsonl([prompt(), assistant()]));
  assert.equal(tick().row.turnEnded, true);

  // A removed transcript is forgotten rather than answered from memory.
  fs.rmSync(file);
  assert.deepEqual([tick().row.turnEnded, tick().state], [undefined, 'running']);

  const blocked = harness(home);
  writeSubagent(home, '.workbuddy', [prompt(), assistant()]);
  const { openSync } = fs;
  t.mock.method(fs, 'openSync', (target, ...args) => {
    if (String(target).endsWith('agent-a1.jsonl')) throw new Error('EACCES');
    return openSync(target, ...args);
  });
  assert.equal(blocked.tick().state, 'running');
});

test('idle WorkBuddy grouping headers never displace the active second-root transcript', (t) => {
  const home = tmpDir(t);
  const old = writeSubagent(home, '.workbuddy', [prompt(), assistant()]);
  fs.utimesSync(old, 1, 1);
  writeSubagent(home, '.workbuddy-ai', [prompt(), reasoning, call]);
  const device = harness(home);
  for (let pass = 1; pass <= 2; pass++) {
    const { row } = device.tick({ includeParent: true });
    assert.equal(row.parentSessionId, PARENT);
    assert.equal(row.turnEnded, false, `pass ${pass}`);
  }
});
