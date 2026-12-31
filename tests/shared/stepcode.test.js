'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  buildStepCodeGraph,
  buildStepCodeReport,
  clearStepCodeCaches,
  loadStepCodeSessions,
  mergeStepCodeGraph,
  mergeStepCodeReport,
  mergeStepCodeScanResult
} = require('../../src/shared/providers/stepcode/usage');
const {
  STEPCODE_SOURCE_CHECK_ID,
  resolveStepCodeSessionsDir
} = require('../../src/shared/providers/stepcode/paths');
const { clientSourceRoots } = require('../../src/shared/clientSources');
const { clientSourceChecks } = require('../../src/shared/clientSourceObservations');
const { watchPathsForClients, watchIgnoreMatcher } = require('../../src/shared/watchPolicy');
const { collectUsageOnce, collectHistoryOnce, tokscaleClientFilter } = require('../../src/shared/collector');
const { extractUsageFromTokscale, normalizeClientName } = require('../../src/shared/usage');

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-stepcode-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function sessionDir(home) {
  return path.join(home, '.stepcode', 'agent', 'sessions');
}

function writeSession(home, project, name, lines) {
  const dir = path.join(sessionDir(home), project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

function sessionHeader(id, timestamp, cwd) {
  return { type: 'session', version: 3, id, timestamp, cwd };
}

function assistant(id, timestamp, model, usage, extra = {}) {
  return {
    type: 'message',
    id,
    timestamp,
    message: {
      role: 'assistant',
      provider: 'step',
      model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        ...usage
      },
      ...extra
    }
  };
}

test('Step Code store resolution mirrors the CLI environment overrides', () => {
  assert.equal(resolveStepCodeSessionsDir({ homeDir: '/home/me', env: {}, platform: 'linux' }),
    '/home/me/.stepcode/agent/sessions');
  assert.equal(resolveStepCodeSessionsDir({ homeDir: '/home/me', env: { STEPCODE_CONFIG_DIR: '.stepcode-dev' }, platform: 'linux' }),
    '/home/me/.stepcode-dev/agent/sessions');
  assert.equal(resolveStepCodeSessionsDir({ homeDir: '/home/me', env: { STEP_CODING_AGENT_DIR: '/data/step-agent' }, platform: 'linux' }),
    '/data/step-agent/sessions');
  assert.equal(resolveStepCodeSessionsDir({
    homeDir: '/home/me',
    env: { STEP_CODING_AGENT_DIR: '/data/step-agent', STEP_CODING_AGENT_SESSION_DIR: '/data/sessions' },
    platform: 'linux'
  }), '/data/sessions');
  assert.equal(resolveStepCodeSessionsDir({ homeDir: 'C:\\Users\\me', env: {}, platform: 'win32' }),
    'C:\\Users\\me\\.stepcode\\agent\\sessions');
});

test('Step Code source roots, health checks and watch policy follow the resolved store', (t) => {
  const home = tempHome(t);
  const root = sessionDir(home);
  const project = path.join(root, '--project--');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'session.jsonl'), '');
  fs.writeFileSync(path.join(project, 'session.jsonl.bak'), '');
  fs.writeFileSync(path.join(project, 'notes.txt'), '');
  const options = { homeDir: home, platform: 'linux', env: {} };
  assert.deepEqual(clientSourceRoots('stepcode', options).stepcode, [
    { id: STEPCODE_SOURCE_CHECK_ID, dir: root }
  ]);
  assert.deepEqual(clientSourceChecks('stepcode', options).stepcode, [
    { id: STEPCODE_SOURCE_CHECK_ID, exists: true }
  ]);
  assert.deepEqual(watchPathsForClients('stepcode', options), [root]);
  const ignored = watchIgnoreMatcher('stepcode', options);
  assert.equal(ignored(path.join(project, 'session.jsonl')), false);
  assert.equal(ignored(path.join(project, 'session.jsonl.bak')), true);
  assert.equal(ignored(path.join(project, 'notes.txt')), true);
});

test('Step Code token contract keeps reasoning inside output and maps cache buckets', (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_step-session.jsonl', [
    sessionHeader('step-session', '2026-12-31T01:00:00.000Z', '/work/repo'),
    { type: 'session_info', name: 'Fix the build' },
    assistant('m1', '2026-12-31T01:00:05.000Z', 'step-5', {
      input: 100, output: 50, cacheRead: 20, cacheWrite: 10, reasoning: 25, totalTokens: 180
    }),
    assistant('m2', '2026-12-31T01:01:00.000Z', 'step-5', {
      input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 15
    })
  ]);
  const sessions = loadStepCodeSessions({ homeDir: home, env: {}, platform: 'linux' });
  assert.equal(sessions.length, 1);
  const report = buildStepCodeReport(sessions, { timeZone: 'UTC' });
  assert.equal(report.totalInput, 110);
  assert.equal(report.totalOutput, 55);
  assert.equal(report.totalCacheRead, 20);
  assert.equal(report.totalCacheWrite, 10);
  assert.equal(report.totalMessages, 2);
  assert.equal(report.totalCost, 0);
  assert.equal(report.entries.length, 1);
  assert.equal(report.entries[0].totalTokens, 195);
  assert.equal(report.entries[0].reasoning, 25);
  assert.equal(report.entries[0].unpricedTokens, 195);
  assert.equal(report.entries[0].sessionTitle, 'Fix the build');
  assert.equal(report.entries[0].workspaceKey, '/work/repo');
  assert.equal(report.sessions[0].title, 'Fix the build');
  assert.deepEqual(report.workspaces, [{ workspaceKey: '/work/repo', path: '/work/repo', label: 'repo' }]);

  const period = extractUsageFromTokscale(report);
  assert.equal(period.totalTokens, 195);
  assert.equal(period.outputTokens, 55);
  assert.equal(period.cacheReadTokens, 20);
  assert.equal(period.cacheWriteTokens, 10);
  assert.equal(period.clients.stepcode, 195);
  assert.equal(period.clientOutputs.stepcode, 55);
});

test('Step Code copied session prefixes count once and subagents keep their parent', (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_original.jsonl', [
    sessionHeader('original', '2026-12-31T01:00:00.000Z', '/work/repo'),
    assistant('shared-1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 100, output: 10 }),
    assistant('shared-2', '2026-12-31T01:01:05.000Z', 'step-5', { input: 200, output: 20 })
  ]);
  writeSession(home, '--repo--', '2026-12-31T02-00-00-000Z_forked.jsonl', [
    sessionHeader('forked', '2026-12-31T02:00:00.000Z', '/work/repo'),
    assistant('shared-1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 100, output: 10 }),
    assistant('shared-2', '2026-12-31T01:01:05.000Z', 'step-5', { input: 200, output: 20 }),
    assistant('fork-new', '2026-12-31T02:00:05.000Z', 'step-5', { input: 300, output: 30 })
  ]);
  writeSession(home, '--repo--', '2026-12-31T01-30-00-000Z_subagent-child.jsonl', [
    sessionHeader('subagent-child', '2026-12-31T01:30:00.000Z', '/work/repo'),
    { type: 'custom', customType: 'step.activity_capabilities', data: { sessionRole: 'subagent', parentSessionId: 'original' } },
    assistant('child-1', '2026-12-31T01:30:05.000Z', 'step-5', { input: 40, output: 4 })
  ]);
  const sessions = loadStepCodeSessions({ homeDir: home, env: {}, platform: 'linux' });
  const report = buildStepCodeReport(sessions, { timeZone: 'UTC' });
  assert.equal(report.totalInput, 640);
  assert.equal(report.totalOutput, 64);
  assert.equal(report.totalMessages, 4);
  const bySession = Object.fromEntries(report.sessions.map((session) => [session.sessionId, session]));
  assert.equal(bySession.original.firstActiveMs, Date.parse('2026-12-31T01:00:05.000Z'));
  assert.equal(bySession.forked.firstActiveMs, Date.parse('2026-12-31T02:00:05.000Z'));
  assert.equal(bySession['subagent-child'].parentSessionId, 'original');
});

test('Step Code reports filter by bucket timezone and calendar range', (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-30T23-30-00-000Z_session.jsonl', [
    sessionHeader('session', '2026-12-30T23:30:00.000Z', '/work/repo'),
    assistant('before-midnight-utc', '2026-12-30T23:30:00.000Z', 'step-5', { input: 10, output: 1 }),
    assistant('after-midnight-utc', '2026-12-31T00:30:00.000Z', 'step-5', { input: 20, output: 2 }),
    assistant('next-day-utc', '2026-12-31T16:30:00.000Z', 'step-5', { input: 40, output: 4 })
  ]);
  const sessions = loadStepCodeSessions({ homeDir: home, env: {}, platform: 'linux' });
  const utcToday = buildStepCodeReport(sessions, { timeZone: 'UTC', since: '2026-12-31', until: '2026-12-31' });
  assert.equal(utcToday.totalInput, 60);
  assert.equal(utcToday.totalOutput, 6);
  // In Asia/Shanghai the UTC evening turn already belongs to Jan 1, while the
  // 23:30 UTC turn lands on Dec 31.
  const shanghaiToday = buildStepCodeReport(sessions, { timeZone: 'Asia/Shanghai', since: '2026-12-31', until: '2026-12-31' });
  assert.equal(shanghaiToday.totalInput, 30);
  assert.equal(shanghaiToday.totalOutput, 3);
  const month = buildStepCodeReport(sessions, { timeZone: 'UTC', month: '2026-12' });
  assert.equal(month.totalInput, 70);
});

test('Step Code pricing uses catalog rates for zero-cost rows and keeps reported cost authoritative', (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_priced.jsonl', [
    sessionHeader('priced', '2026-12-31T01:00:00.000Z', '/work/repo'),
    assistant('priced-1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 1000, output: 100, cacheRead: 200 }),
    assistant('reported-1', '2026-12-31T01:01:05.000Z', 'reported-model', { input: 10, output: 2, cost: { total: 0.5 } })
  ]);
  const sessions = loadStepCodeSessions({ homeDir: home, env: {}, platform: 'linux' });
  const report = buildStepCodeReport(sessions, {
    timeZone: 'UTC',
    pricingByModel: {
      'step-5': { inputCostPerToken: 0.001, outputCostPerToken: 0.002, cacheReadInputTokenCost: 0.0005 }
    }
  });
  const priced = report.entries.find((entry) => entry.model === 'step-5');
  const reported = report.entries.find((entry) => entry.model === 'reported-model');
  assert.equal(priced.cost, 1.3);
  assert.equal(priced.unpricedTokens, undefined);
  assert.equal(reported.cost, 0.5);
  assert.equal(reported.unpricedTokens, undefined);
  const missingRate = buildStepCodeReport(sessions, {
    timeZone: 'UTC',
    pricingByModel: { 'step-5': { inputCostPerToken: 0.001 } }
  }).entries.find((entry) => entry.model === 'step-5');
  assert.equal(missingRate.cost, 1);
  assert.equal(missingRate.unpricedTokens, 300);
});

test('mergeStepCodeScanResult folds native reports into serial, windowed and graph shapes', async (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_session.jsonl', [
    sessionHeader('session', '2026-12-31T01:00:00.000Z', '/work/repo'),
    assistant('m1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 100, output: 10 }),
    assistant('m2', '2026-12-30T01:00:05.000Z', 'step-5', { input: 50, output: 5 })
  ]);
  const env = {};
  const common = { homeDir: home, env, platform: 'linux', timeZone: 'UTC', nowMs: Date.parse('2026-12-31T12:00:00Z') };
  const base = {
    entries: [{ client: 'claude', model: 'opus', input: 1, output: 2, sessionId: 'claude-session' }],
    sessions: [{ client: 'claude', sessionId: 'claude-session', title: 'Claude work' }],
    workspaces: [], totalInput: 1, totalOutput: 2, totalCacheRead: 0, totalCacheWrite: 0,
    totalMessages: 1, totalCost: 0.25
  };
  const merged = await mergeStepCodeScanResult(base, { ...common, flags: ['--today'] });
  assert.equal(merged.entries.length, 2);
  assert.equal(merged.totalInput, 101);
  assert.equal(merged.totalOutput, 12);
  assert.equal(merged.totalCost, 0.25);
  assert.equal(merged.sessions.length, 2);
  assert.equal(merged.workspaces[0].workspaceKey, '/work/repo');

  const windows = await mergeStepCodeScanResult({
    schemaVersion: 1,
    windows: {
      today: { entries: [] },
      month: { entries: [] }
    }
  }, {
    ...common,
    leadingFlags: ['--window', 'today:2026-12-31:2026-12-31', '--window', 'month:2026-12-01:2026-12-31']
  });
  assert.equal(windows.windows.today.totalInput, 100);
  assert.equal(windows.windows.month.totalInput, 150);

  const graph = await mergeStepCodeScanResult({
    contributions: [{ date: '2026-12-31', clients: [{ client: 'claude', modelId: 'opus', tokens: { input: 1 }, cost: 0 }] }]
  }, { ...common, flags: [] });
  assert.equal(graph.contributions.length, 2);
  const today = graph.contributions.find((row) => row.date === '2026-12-31');
  assert.deepEqual(today.clients.map((row) => row.client), ['claude', 'stepcode']);
});

test('mergeStepCodeReport and mergeStepCodeGraph never mutate their inputs', () => {
  const base = { entries: [], sessions: [], workspaces: [], totalInput: 1, totalCost: 0.1 };
  const add = buildStepCodeReport([], {});
  const merged = mergeStepCodeReport(base, { ...add, entries: [{ client: 'stepcode', model: 'step-5', input: 5 }], totalInput: 5 });
  assert.equal(base.entries.length, 0);
  assert.equal(base.totalInput, 1);
  assert.equal(merged.totalInput, 6);
  const graphBase = { contributions: [{ date: '2026-12-31', clients: [] }] };
  const graph = mergeStepCodeGraph(graphBase, {
    contributions: [{ date: '2026-12-31', clients: [{ client: 'stepcode', modelId: 'step-5' }], cost: 0 }]
  });
  assert.equal(graphBase.contributions[0].clients.length, 0);
  assert.equal(graph.contributions[0].clients.length, 1);
});

test('Step Code native reports and graph shapes need no tokscale fork client', async (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_session.jsonl', [
    sessionHeader('session', '2026-12-31T01:00:00.000Z', '/work/repo'),
    assistant('m1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 100, output: 10 })
  ]);
  const report = await mergeStepCodeScanResult({ entries: [] }, {
    homeDir: home, env: {}, platform: 'linux', timeZone: 'UTC',
    flags: ['--today'], nowMs: Date.parse('2026-12-31T12:00:00Z')
  });
  assert.equal(report.entries[0].client, 'stepcode');
  const graph = buildStepCodeGraph(loadStepCodeSessions({ homeDir: home, env: {}, platform: 'linux' }), { timeZone: 'UTC' });
  assert.equal(graph.contributions[0].clients[0].client, 'stepcode');
  assert.equal(normalizeClientName('Step Code'), 'stepcode');
  assert.equal(normalizeClientName('step-code'), 'stepcode');
  assert.equal(tokscaleClientFilter('stepcode'), 'stepcode');
});

test('collectUsageOnce and collectHistoryOnce include Step Code end to end', async (t) => {
  clearStepCodeCaches();
  const home = tempHome(t);
  writeSession(home, '--repo--', '2026-12-31T01-00-00-000Z_session.jsonl', [
    sessionHeader('session', '2026-12-31T01:00:00.000Z', '/work/repo'),
    { type: 'session_info', name: 'Step Code integration' },
    assistant('m1', '2026-12-31T01:00:05.000Z', 'step-5', { input: 100, output: 10, cacheRead: 5 })
  ]);
  const summary = await collectUsageOnce({
    clients: 'stepcode', allTimeSince: '2026-01-01', deviceId: 'stepcode-test',
    now: '2026-12-31T12:00:00Z', homeDir: home, env: {}, platform: 'linux',
    limitsEnabled: false, codexLocalUsageEnabled: false, wslScanEnabled: false,
    projectsEnabled: true, historyEnabled: false, dailyHistoryArchiveEnabled: false,
    nativeRangesEnabled: true, lookupModelPricing: async () => null
  });
  assert.equal(summary.today.totalTokens, 115);
  assert.equal(summary.month.totalTokens, 115);
  assert.equal(summary.allTime.totalTokens, 115);
  assert.equal(summary.today.clients.stepcode, 115);
  const session = Object.values(summary.today.sessions)[0];
  assert.equal(session.title, 'Step Code integration');
  assert.equal(session.projectLabel, 'repo');
  assert.equal(summary.clientStatus.stepcode, 'active');
  assert.equal(summary.clientHealth.clients.stepcode.overall, 'healthy');
  assert.deepEqual(Object.keys(summary.nativeRanges || {}), ['yesterday', 'week', 'last7', 'last30']);

  const history = await collectHistoryOnce({
    clients: 'stepcode', homeDir: home, env: {}, platform: 'linux',
    timeZone: 'UTC', todayKey: '2026-12-31', lookupModelPricing: async () => null
  });
  assert.equal(history.daily.length, 1);
  assert.equal(history.daily[0].date, '2026-12-31');
  assert.equal(history.daily[0].tokens, 115);
  assert.equal(history.daily[0].perClient.stepcode.tokens, 115);
});
