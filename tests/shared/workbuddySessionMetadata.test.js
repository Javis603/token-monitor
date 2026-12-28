'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { applySessionMetadata, projectIdentity } = require('../../src/shared/sessionMetadata');
const { resolveSessionFile } = require('../../src/shared/sessionFiles');
const { readSessionDetail } = require('../../src/shared/sessionDetail');

let sqlite = null;
try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; }

function makeWorkbuddyDb(home, rows, rootName = '.workbuddy') {
  assert.ok(sqlite?.DatabaseSync, 'node:sqlite is required for the WorkBuddy db fixture');
  const dbPath = path.join(home, rootName, 'workbuddy.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new sqlite.DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, custom_title TEXT)');
    const insert = db.prepare('INSERT INTO sessions (id, title, custom_title) VALUES (?, ?, ?)');
    for (const row of rows) insert.run(row.id, row.title ?? null, row.customTitle ?? null);
  } finally {
    db.close();
  }
  return dbPath;
}

function dbDeps() {
  return { sqlite, workbuddyDbTitleCache: new Map() };
}

const tmpDirs = [];
test.after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

const SESSION = '104ae982fbaa4e6383d9e0843b145ced';

function transcript() {
  return [
    JSON.stringify({
      type: 'custom-title',
      customTitle: '手改的标题',
      timestamp: 1776418026391,
      sessionId: SESSION
    }),
    JSON.stringify({
      type: 'ai-title',
      aiTitle: '生成的标题',
      timestamp: 1776418025188,
      sessionId: SESSION
    }),
    JSON.stringify({
      type: 'message',
      role: 'user',
      timestamp: 1776418025188,
      sessionId: SESSION,
      cwd: 'D:\\work\\demo',
      // The conversation opener wraps its context in a user-context envelope
      // and carries the prompt in a <user_query> tag after it.
      content: [{
        type: 'input_text',
        text: '<system-reminder data-role="user-context">\n<user_info>\nWorkspace Folder: D:\\work\\demo\n</user_info>\n</system-reminder>\n<user_query>你好</user_query>'
      }]
    }),
    JSON.stringify({
      id: 'call-1',
      type: 'function_call',
      name: 'Read',
      status: 'completed',
      timestamp: 1776418030000,
      sessionId: SESSION,
      providerData: {
        messageId: 'm1',
        model: 'glm-5.3-flash',
        rawUsage: {
          prompt_tokens: 1000,
          total_tokens: 1050,
          completion_tokens: 50,
          prompt_cache_hit_tokens: 400,
          completion_thinking_tokens: 10
        }
      }
    }),
    JSON.stringify({
      type: 'message',
      role: 'assistant',
      status: 'completed',
      timestamp: 1776418031000,
      sessionId: SESSION,
      providerData: { messageId: 'm1' },
      content: [{ type: 'output_text', text: '好的' }]
    })
  ].join('\n') + '\n';
}

function makeHome(rootName) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-'));
  tmpDirs.push(home);
  const dir = path.join(home, rootName, 'projects', 'c-Users-me-WorkBuddy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), transcript());
  return home;
}

test('resolves a workbuddy session from either home', () => {
  const legacy = makeHome('.workbuddy');
  try {
    assert.equal(resolveSessionFile('workbuddy', SESSION, legacy), path.join(
      legacy, '.workbuddy', 'projects', 'c-Users-me-WorkBuddy', `${SESSION}.jsonl`
    ));
  } finally { fs.rmSync(legacy, { recursive: true, force: true }); }

  const moved = makeHome('.workbuddy-ai');
  try {
    // 5.5 moved the home; tokscale scans both, so both stay resolvable.
    assert.equal(resolveSessionFile('workbuddy', SESSION, moved), path.join(
      moved, '.workbuddy-ai', 'projects', 'c-Users-me-WorkBuddy', `${SESSION}.jsonl`
    ));
  } finally { fs.rmSync(moved, { recursive: true, force: true }); }
});

test('the user\u2019s custom title outranks the generated one', () => {
  const home = makeHome('.workbuddy');
  const periods = {
    today: { sessions: { [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION } } },
    month: { sessions: {} },
    allTime: { sessions: {} }
  };
  applySessionMetadata(periods, home, {});
  const session = periods.today.sessions[`workbuddy:${SESSION}`];
  assert.equal(session.title, '手改的标题');
  assert.equal(session.turnEnded, true);
  const identity = projectIdentity('D:\\work\\demo');
  assert.equal(session.projectId, identity.projectId);
  assert.equal(session.projectLabel, identity.projectLabel);
});

for (const cached of [false, true]) {
  test(`isolates equal CodeBuddy and WorkBuddy session IDs with ${cached ? 'cached' : 'missing'} WorkBuddy metadata`, () => {
    const home = makeHome('.workbuddy');
    const workbuddyFile = resolveSessionFile('workbuddy', SESSION, home);
    fs.writeFileSync(workbuddyFile, JSON.stringify({ type: 'message', role: 'user', timestamp: 1776418025188, content: [] }) + '\n');
    const codebuddyDir = path.join(home, '.codebuddy', 'projects', 'other-project');
    fs.mkdirSync(codebuddyDir, { recursive: true });
    fs.writeFileSync(path.join(codebuddyDir, `${SESSION}.jsonl`), [
      JSON.stringify({ type: 'ai-title', aiTitle: 'CodeBuddy title' }),
      JSON.stringify({ type: 'message', role: 'assistant', status: 'completed', cwd: '/codebuddy-project', timestamp: 1776418025188 })
    ].join('\n'));
    const workbuddyMeta = cached
      ? { title: 'WorkBuddy title', turnEnded: false, ...projectIdentity('/workbuddy-project') }
      : {};
    const metadataCache = new Map(cached ? [[`workbuddy:${SESSION}`, workbuddyMeta]] : []);
    const sessions = {
      [`codebuddy:${SESSION}`]: { client: 'codebuddy', sessionId: SESSION },
      [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION }
    };
    applySessionMetadata({ today: { sessions } }, home, { metadataCache });
    const codebuddy = sessions[`codebuddy:${SESSION}`];
    const workbuddy = sessions[`workbuddy:${SESSION}`];
    assert.equal(codebuddy.title, 'CodeBuddy title');
    assert.equal(codebuddy.turnEnded, true);
    assert.equal(codebuddy.projectId, projectIdentity('/codebuddy-project').projectId);
    for (const field of ['title', 'turnEnded', 'projectId', 'projectLabel']) {
      assert.equal(workbuddy[field], workbuddyMeta[field], `WorkBuddy ${field} stays in its client namespace`);
      assert.equal(metadataCache.get(`workbuddy:${SESSION}`)[field], workbuddyMeta[field]);
    }
  });
}

test('falls back to the workbuddy.db title when the transcript has no title record', () => {
  const home = makeHome('.workbuddy');
  // Newer builds write the title only into workbuddy.db: the transcript
  // carries messages but no ai-title/custom-title record at all.
  fs.writeFileSync(resolveSessionFile('workbuddy', SESSION, home), [
    JSON.stringify({ type: 'message', role: 'user', timestamp: 1776418025188, sessionId: SESSION, content: [{ type: 'input_text', text: '你好' }] })
  ].join('\n') + '\n');
  makeWorkbuddyDb(home, [
    { id: SESSION, title: '数据库里的标题' },
    { id: 'db-only-session', title: '生成标题', customTitle: '手改标题' }
  ]);
  const sessions = {
    [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION },
    'workbuddy:db-only-session': { client: 'workbuddy', sessionId: 'db-only-session' }
  };
  applySessionMetadata({ today: { sessions } }, home, dbDeps());
  assert.equal(sessions[`workbuddy:${SESSION}`].title, '数据库里的标题');
  // A database-only session (no transcript) still surfaces its custom title.
  assert.equal(sessions['workbuddy:db-only-session'].title, '手改标题');
});

test('a transcript title still outranks a generated workbuddy.db title', () => {
  const home = makeHome('.workbuddy');
  makeWorkbuddyDb(home, [{ id: SESSION, title: '数据库里的标题' }]);
  const sessions = { [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION } };
  applySessionMetadata({ today: { sessions } }, home, dbDeps());
  assert.equal(sessions[`workbuddy:${SESSION}`].title, '手改的标题');
});

test('workbuddy.db custom title overrides a stale transcript title', () => {
  const home = makeHome('.workbuddy');
  makeWorkbuddyDb(home, [{
    id: SESSION,
    title: 'workbuddy-gpt-resposes-proxy',
    customTitle: 'workbuddy-gpt-resposes-proxy'
  }]);
  const sessions = { [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION } };
  applySessionMetadata({ today: { sessions } }, home, dbDeps());
  assert.equal(sessions[`workbuddy:${SESSION}`].title, 'workbuddy-gpt-resposes-proxy');
});

test('a current database row with blank titles does not fall through to the older home', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-'));
  tmpDirs.push(home);
  const sessionId = 'database-only-session';
  makeWorkbuddyDb(home, [{ id: sessionId, title: '旧标题', customTitle: '旧自定义标题' }]);
  makeWorkbuddyDb(home, [{ id: sessionId }], '.workbuddy-ai');
  const sessions = { [`workbuddy:${sessionId}`]: { client: 'workbuddy', sessionId } };
  applySessionMetadata({ today: { sessions } }, home, dbDeps());
  assert.equal(sessions[`workbuddy:${sessionId}`].title, undefined);
});

test('parses a workbuddy transcript into the shared detail shape', () => {
  const home = makeHome('.workbuddy');
  const detail = readSessionDetail({
    client: 'workbuddy',
    sessionId: SESSION,
    period: 'total',
    sessionCost: 0.2,
    home
  });
  assert.equal(detail.found, true);
  assert.equal(detail.exchanges.length, 1);
  const [exchange] = detail.exchanges;
  assert.equal(exchange.promptPreview, '你好');
  assert.deepEqual(exchange.tools, ['Read']);
  assert.deepEqual(
    [exchange.tokens.input, exchange.tokens.output, exchange.tokens.cacheRead],
    [600, 50, 400]
  );
});

test('reads an older transcript that groups neither id nor cache fields', () => {
  // Older builds wrote a bare snake-case `usage` with no
  // `providerData.messageId` at all: each usage-bearing record is its own
  // response, and the calls before it — which nothing ties to a response —
  // ride the next turn's tools. Verified against tokscale: a real transcript
  // in this shape folds to the scan's exact input, output and message count.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-old-'));
  tmpDirs.push(home);
  const dir = path.join(home, '.workbuddy', 'projects', 'c-Users-me-WorkBuddy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'old1.jsonl'), [
    JSON.stringify({
      type: 'message', role: 'user', timestamp: 1776418025188, sessionId: 'old1',
      content: [{ type: 'input_text', text: '第一条' }]
    }),
    JSON.stringify({
      id: 'c1', type: 'function_call', name: 'Read', timestamp: 1776418030000,
      sessionId: 'old1', providerData: {}
    }),
    JSON.stringify({
      type: 'message', role: 'assistant', timestamp: 1776418031000, sessionId: 'old1',
      providerData: { model: 'auto', usage: { input_tokens: 29254, output_tokens: 116, total_tokens: 29370 } },
      content: [{ type: 'output_text', text: '答' }]
    }),
    JSON.stringify({
      type: 'message', role: 'user', timestamp: 1776418040000, sessionId: 'old1',
      content: [{ type: 'input_text', text: '第二条' }]
    }),
    JSON.stringify({
      type: 'message', role: 'assistant', timestamp: 1776418041000, sessionId: 'old1',
      providerData: { model: 'auto', usage: { input_tokens: 48294, output_tokens: 274, total_tokens: 48568 } },
      content: [{ type: 'output_text', text: '答2' }]
    })
  ].join('\n') + '\n');

  const detail = readSessionDetail({ client: 'workbuddy', sessionId: 'old1', period: 'total', home });
  assert.equal(detail.found, true);
  assert.equal(detail.exchanges.length, 2);
  assert.deepEqual(detail.exchanges.map((ex) => ex.promptPreview), ['第一条', '第二条']);
  const [first, second] = detail.exchanges;
  assert.deepEqual([first.tools, second.tools], [['Read'], []]);
  assert.deepEqual(
    [first.tokens.input, first.tokens.output],
    [29254, 116]
  );
  assert.deepEqual([second.tokens.input, second.tokens.output], [48294, 274]);
  assert.equal(detail.totals.turnCount, 2);
});

for (const client of ['codebuddy', 'workbuddy']) {
  test(`${client} keeps ungrouped tools within real user prompt boundaries`, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'buddy-tools-boundary-'));
    tmpDirs.push(home);
    const dir = path.join(home, `.${client}`, 'projects', 'test');
    fs.mkdirSync(dir, { recursive: true });
    const prompt = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
    for (const realPrompt of [true, false]) {
      const records = [
        prompt('A'),
        { type: 'function_call', name: 'Read' },
        prompt(realPrompt ? 'B' : '<system-reminder>tool context</system-reminder>'),
        { type: 'function_call', name: 'Edit' },
        { type: 'message', role: 'assistant', providerData: { usage: { input_tokens: 7, output_tokens: 2 } } }
      ];
      fs.writeFileSync(path.join(dir, 'boundary.jsonl'), records.map(JSON.stringify).join('\n'));
      const detail = readSessionDetail({ client, sessionId: 'boundary', home, env: {} });
      assert.equal(detail.found, true);
      assert.deepEqual(detail.exchanges.map((exchange) => exchange.promptPreview), realPrompt ? ['B'] : ['A']);
      assert.deepEqual(detail.exchanges.map((exchange) => exchange.tools), realPrompt ? [['Edit']] : [['Read', 'Edit']]);
      assert.equal(detail.totals.turnCount, 1);
      assert.equal(detail.totals.totalTokens, 9);
    }
  });
}

function writeChild(home, root, parent = SESSION) {
  const directory = path.join(home, root, 'projects', 'c-Users-me-WorkBuddy', parent, 'subagents');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'agent-a.jsonl');
  fs.writeFileSync(file, '{"type":"session-meta","sessionId":"agent-a"}\n'
    + transcript().replaceAll(SESSION, 'child').replace('你好', 'child prompt'));
  return file;
}

for (const root of ['.workbuddy', '.workbuddy-ai']) {
  test(`WorkBuddy detail finds the child by record id in ${root} and keeps parent detail separate`, () => {
    const home = makeHome(root);
    writeChild(home, root);
    const detail = sessionId => readSessionDetail({ client: 'workbuddy', sessionId, period: 'total', home });
    assert.equal(detail('child').exchanges[0]?.promptPreview, 'child prompt');
    assert.equal(detail(SESSION).exchanges[0].promptPreview, '你好');
    assert.equal(detail('unknown').found, false);
  });

  test(`WorkBuddy groups idle ${root} children once without changing usage or reading old turn state`, () => {
    const { groupSessionRows, sessionRowsForPeriod } = require('../../src/electron/renderer/sessionRows');
    const home = makeHome(root);
    const file = writeChild(home, root);
    fs.utimesSync(file, 1, 1);
    const deps = { codebuddySubagentDeps: { groupingCache: new Map() } };
    for (const period of ['today', 'month', 'allTime']) {
      const child = { client: 'workbuddy', sessionId: 'child', totalTokens: 7 };
      const sessions = {
        [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION, totalTokens: 10 },
        'workbuddy:child': child
      };
      applySessionMetadata({ [period]: { sessions } }, home, deps);
      const publicRow = { client: 'workbuddy', sessionId: 'child', totalTokens: 7, parentSessionId: SESSION };
      assert.deepEqual(JSON.parse(JSON.stringify(child)), publicRow);
      assert.deepEqual(structuredClone(child), publicRow);
      // Parent file times drive local display labels, which are unrelated to grouping.
      const parent = sessions[`workbuddy:${SESSION}`];
      delete parent.startedAt;
      delete parent.lastUsedAt;
      const groups = groupSessionRows(sessionRowsForPeriod({ sessions }));
      assert.deepEqual(groups.map(group => [group.sessionGroup, group.value]), [[`subagents:workbuddy:${SESSION}`, 17]]);
    }
  });
}

test('a named WorkBuddy session across roots takes priority over a matching sub-agent header', () => {
  const home = makeHome('.workbuddy');
  writeChild(home, '.workbuddy');
  const directory = path.join(home, '.workbuddy-ai', 'projects', 'other');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'child.jsonl');
  fs.writeFileSync(file, transcript().replaceAll(SESSION, 'child'));
  assert.equal(resolveSessionFile('workbuddy', 'child', home), file);
  const sessions = {
    [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION },
    'workbuddy:child': { client: 'workbuddy', sessionId: 'child' }
  };
  applySessionMetadata({ today: { sessions } }, home, {});
  assert.equal(sessions['workbuddy:child'].parentSessionId, undefined);
});

test('WorkBuddy accepts a previously resolved parent and rejects conflicting parent directories', () => {
  const home = makeHome('.workbuddy');
  writeChild(home, '.workbuddy');
  const sessions = {
    [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION },
    'workbuddy:other': { client: 'workbuddy', sessionId: 'other' },
    'workbuddy:child': { client: 'workbuddy', sessionId: 'child', lastUsedAt: new Date().toISOString() }
  };
  const collect = () => {
    const period = { sessions: structuredClone(sessions) };
    applySessionMetadata({ today: period }, home, { resolvedSessionKeys: new Set([`workbuddy:${SESSION}`]) });
    return period.sessions['workbuddy:child'];
  };
  const child = collect();
  assert.equal(child.parentSessionId, SESSION);
  assert.equal(child.turnEnded, true);
  writeChild(home, '.workbuddy-ai', 'other');
  assert.equal(collect().parentSessionId, undefined);
});

test('WorkBuddy watch ticks accept a parent only when represented in a decorated or retained period', () => {
  const home = makeHome('.workbuddy');
  writeChild(home, '.workbuddy');
  for (const period of [null, 'month', 'allTime']) {
    const child = { client: 'workbuddy', sessionId: 'child' };
    const parent = { client: 'workbuddy', sessionId: SESSION };
    const retainedProjectPeriods = period ? { [period]: { sessions: { [`workbuddy:${SESSION}`]: parent } } } : {};
    applySessionMetadata({ today: { sessions: { 'workbuddy:child': child } } }, home, { retainedProjectPeriods });
    assert.equal(child.parentSessionId, period ? SESSION : undefined);
    assert.deepEqual(parent, { client: 'workbuddy', sessionId: SESSION });
  }
});

for (const evidence of ['conflicting directory', 'named transcript']) {
  test(`WorkBuddy revokes only inferred parents after a later ${evidence}`, () => {
    const home = makeHome('.workbuddy');
    writeChild(home, '.workbuddy');
    writeChild(home, '.workbuddy-ai', 'other');
    const deps = { metadataCache: new Map(), retryMisses: true };
    const child = () => ({ client: 'workbuddy', sessionId: 'child' });
    const today = { sessions: {
      [`workbuddy:${SESSION}`]: { client: 'workbuddy', sessionId: SESSION },
      'workbuddy:child': child()
    } };
    const month = { sessions: { 'workbuddy:child': { ...child(), parentSessionId: SESSION } } };
    applySessionMetadata({ today, month }, home, deps);
    assert.equal(today.sessions['workbuddy:child'].parentSessionId, SESSION);

    const allTime = { sessions: { 'workbuddy:child': child() } };
    if (evidence === 'conflicting directory') {
      allTime.sessions['workbuddy:other'] = { client: 'workbuddy', sessionId: 'other' };
    } else {
      const file = path.join(home, '.workbuddy', 'projects', 'c-Users-me-WorkBuddy', 'child.jsonl');
      fs.writeFileSync(file, transcript().replaceAll(SESSION, 'child'));
    }
    applySessionMetadata({ today, month, allTime }, home, deps);
    assert.equal(allTime.sessions['workbuddy:child'].parentSessionId, undefined);
    assert.equal(today.sessions['workbuddy:child'].parentSessionId, undefined);
    assert.equal(month.sessions['workbuddy:child'].parentSessionId, SESSION);
    assert.equal(deps.metadataCache.get('workbuddy:child')?.parentSessionId, undefined);
  });
}

test('an initial WorkBuddy parent conflict leaves the session timestamp fallback available', () => {
  const home = makeHome('.workbuddy');
  const sessionId = '2026-01-02T03:04:05.000Z';
  for (const parent of [SESSION, 'other']) {
    const file = writeChild(home, '.workbuddy', parent);
    fs.writeFileSync(file, transcript().replaceAll(SESSION, sessionId));
  }
  const sessions = Object.fromEntries([SESSION, 'other', sessionId].map(id => [
    `workbuddy:${id}`, { client: 'workbuddy', sessionId: id }
  ]));
  applySessionMetadata({ today: { sessions } }, home, {});
  assert.equal(sessions[`workbuddy:${sessionId}`].startedAt, sessionId);
  assert.equal(sessions[`workbuddy:${sessionId}`].parentSessionId, undefined);
});
