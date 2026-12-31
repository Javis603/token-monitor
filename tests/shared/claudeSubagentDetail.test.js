'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { readSessionDetail } = require('../../src/shared/sessionDetail');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-claude-detail-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, '.claude', 'projects', '-project');
  const agents = path.join(project, 's', 'subagents');
  fs.mkdirSync(agents, { recursive: true });
  const write = (name, rows) => fs.writeFileSync(path.join(project, name),
    rows.map(row => JSON.stringify({ sessionId: 's', ...row })).join('\n'));
  return {
    main: rows => write('s.jsonl', rows),
    workflow(name, rows) {
      const folder = path.join(agents, 'workflows', 'report');
      fs.mkdirSync(folder, { recursive: true });
      write(path.relative(project, path.join(folder, name)), rows.map(row => ({ isSidechain: true, ...row })));
    },
    child(id, rows, toolUseId) {
      const stem = path.join(agents, 'agent-' + id);
      write(path.relative(project, stem + '.jsonl'), rows.map(row => ({ isSidechain: true, agentId: id, ...row })));
      if (toolUseId) fs.writeFileSync(stem + '.meta.json', JSON.stringify({ toolUseId }));
    },
    read: (options = {}) => readSessionDetail({ client: 'claude', sessionId: 's', home, useEnvRoots: false, ...options })
  };
}

const at = minute => new Date(2026, 6, 14, 23, 55 + minute).toISOString();
const prompt = content => ({ type: 'user', message: { content } });
const call = id => ({ type: 'tool_use', name: 'Agent', id });
const reply = (id, minute, input, ...content) => ({
  type: 'assistant', timestamp: at(minute), requestId: 'req-' + id,
  message: { id, model: 'claude-sonnet-4-5', usage: { input_tokens: input }, content }
});
const result = (id, agentId) => ({
  ...prompt([{ type: 'tool_result', tool_use_id: id }]),
  toolUseResult: { agentId, status: 'async_launched', totalTokens: 500 }
});

test('Claude attributes background usage and its completion to the launching prompt, even after a later question', t => {
  const { main, child, read } = fixture(t);
  const notification = {
    ...prompt('<task-notification>\n<task-id>a</task-id>\n<tool-use-id>tool-a</tool-use-id>\n</task-notification>'),
    origin: { kind: 'task-notification' }
  };
  main([
    prompt('First'), reply('start', 0, 100, call('tool-a')), result('tool-a', 'a'),
    prompt('Unrelated'), reply('other', 3, 100), notification, reply('done', 7, 100)
  ]);
  child('a', [prompt('private instructions'), reply('work', 6, 500, { type: 'tool_use', name: 'Read' })]);
  const detail = read({ sessionCost: 0.08 });
  assert.equal(detail.totals.totalTokens, 800);
  assert.deepEqual(detail.exchanges.map(ex => [ex.promptPreview, ex.tokens.total]), [['First', 700], ['Unrelated', 100]]);
  assert.equal(detail.exchanges[1].costEstimate, 0.01);
  assert.deepEqual(detail.exchanges[0].turns.map(turn => turn.timestamp), [at(0), at(6), at(7)]);
  assert.deepEqual(detail.exchanges[0].tools, ['Agent', 'Read']);
  const day = read({ period: 'range:2026-07-15:2026-07-15' });
  assert.deepEqual(day.exchanges.map(ex => [ex.promptPreview, ex.tokens.total]), [['First', 600]]);
});

test('Claude resolves parallel and nested agents by tool id, not file order or completion time', t => {
  const { main, child, read } = fixture(t);
  main([
    prompt('First'), reply('one', 0, 10, call('outer'), call('sibling')),
    prompt('Second'), reply('two', 1, 20, call('last'))
  ]);
  child('a', [reply('leaf', 5, 40)], 'inner');
  child('b', [reply('parallel', 2, 50)], 'sibling');
  child('c', [reply('other', 3, 60)], 'last');
  child('z', [reply('parent', 4, 30, call('inner'))], 'outer');
  const { exchanges } = read();
  assert.deepEqual(exchanges.map(ex => ex.tokens.total), [130, 80]);
  assert.deepEqual(exchanges[0].turns.map(turn => turn.tokens.total), [10, 50, 30, 40]);
});

test('Claude counts shared-session replies once, ignoring copied rows and distinct session ids', t => {
  const { main, child, read } = fixture(t);
  const replay = reply('same', 0, 10, call('tool-a'));
  main([prompt('First'), replay, result('tool-a', 'a')]);
  const distinct = { ...reply('same', 1, 20), requestId: 'another-request' };
  child('a', [replay, distinct, distinct]);
  child('c', [{ ...reply('not-sidechain', 2, 999), isSidechain: false }]);
  child('b', [{ ...reply('another-session', 2, 999), sessionId: 'other' }]);
  const { totals, exchanges } = read();
  assert.equal(totals.totalTokens, 30);
  assert.equal(totals.turnCount, 2);
  assert.equal(exchanges.length, 1);
});

test('Claude defers nested completion routing until the launching agent has been read', t => {
  const { main, child, read } = fixture(t);
  main([
    prompt('First'), reply('outer', 0, 10, call('outer')),
    prompt('Second'), reply('second', 1, 20),
    { ...prompt('<task-notification><tool-use-id>inner</tool-use-id></task-notification>'), origin: { kind: 'task-notification' } },
    reply('done', 5, 60)
  ]);
  child('a', [reply('parent', 2, 30, call('inner'))], 'outer');
  child('b', [reply('leaf', 3, 40)], 'inner');
  assert.deepEqual(read().exchanges.map(ex => [ex.promptPreview, ex.tokens.total]), [['First', 140], ['Second', 20]]);

  // A parent with no billable reply can still own a nested invocation.
  child('a', [{ type: 'assistant', message: { content: [call('inner')] } }], 'outer');
  assert.deepEqual(read().exchanges.map(ex => [ex.promptPreview, ex.tokens.total]), [['First', 110], ['Second', 20]]);
});

test('Claude reads workflow agent transcripts without counting the orchestration journal', t => {
  const { main, workflow, read } = fixture(t);
  main([prompt('Run'), { type: 'system', message: null }, reply('start', 0, 10, call('task')), result('task', 'a')]);
  workflow('journal.jsonl', [reply('journal', 1, 999)]);
  workflow('agent-a.jsonl', [reply('work', 2, 20)]);
  assert.deepEqual(read().exchanges.map(ex => ex.tokens.total), [30]);
});

test('Claude never attributes an entire resumed agent to its last caller', t => {
  const { main, child, read } = fixture(t);
  main([
    prompt('First'), reply('one', 0, 10, call('start')), result('start', 'a'),
    prompt('Next'), reply('two', 2, 20, call('resume')), result('resume', 'a')
  ]);
  child('a', [reply('agent1', 1, 30), reply('agent2', 3, 40)], 'start');
  assert.deepEqual(read().exchanges.map(ex => ex.tokens.total), [10, 20, 70]);
});

test('Claude keeps unlinked child usage separate without presenting its internal prompt as user input', t => {
  const { main, child, read } = fixture(t);
  main([prompt('Visible'), reply('parent', 0, 10)]);
  child('a', [prompt('private instructions'), reply('unlinked', 3, 30)]);
  const detail = read();
  assert.deepEqual(detail.exchanges.map(ex => ex.tokens.total), [10, 30]);
  assert.doesNotMatch(JSON.stringify(detail), /private instructions/);
});
