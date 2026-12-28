'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { collectUsageOnce, localTodayKey, startCollector } = require('../../src/shared/collector');

const model = 'bridge-model';
const now = new Date(2026, 2, 3, 15);
const today = localTodayKey(now);
const at = (day, minute = 0) => new Date(2026, 2, day, 14, minute);
const rate = { inputCostPerToken: 0.01, outputCostPerToken: 0.02, cacheReadInputTokenCost: 0.001, cacheCreationInputTokenCost: 0.03 };

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-switch-usage-'));
  const dbDir = path.join(homeDir, '.cc-switch');
  fs.mkdirSync(dbDir);
  const file = path.join(dbDir, 'cc-switch.db');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE proxy_request_logs (
    request_id TEXT PRIMARY KEY, app_type TEXT, data_source TEXT, status_code INTEGER,
    model TEXT, request_model TEXT, created_at INTEGER, input_token_semantics INTEGER,
    input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_creation_tokens INTEGER,
    total_cost_usd TEXT)`);
  let next = 0;
  function add({ app = 'claude-desktop', source = 'proxy', status = 200, served = model,
    time = at(3), input = 10, output = 2, read = 100, write = 0, semantics = 2 } = {}) {
    db.prepare('INSERT INTO proxy_request_logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      `local-only-${++next}`, app, source, status, served, 'requested-name', time.getTime() / 1000,
      semantics, input, output, read, write, '0');
  }
  const projects = path.join(homeDir, '.claude', 'projects', 'example');
  fs.mkdirSync(projects, { recursive: true });
  const transcript = path.join(projects, 'session.jsonl');
  const options = {
    homeDir, deviceId: 'device', now, clients: 'claude', allTimeSince: '2026-01-01', includeHistory: true,
    env: {}, pricingRevision: 'test-cc-switch',
    runTokscale: async () => ({ entries: [] }), runGraph: async () => ({ contributions: [] }),
    lookupModelPricing: async () => ({ pricing: rate })
  };
  return { add, options, db, transcript };
}

function nativeSession(f) {
  const rows = [0, 2, 0].map((output, index) => ({
    type: 'assistant', timestamp: new Date(at(3).getTime() + (index === 0 ? -12000 : 250)).toISOString(),
    message: { id: index === 2 ? 'missing' : 'split', model, usage: {
      input_tokens: output ? 10 : 0, output_tokens: output, cache_read_input_tokens: output ? 100 : 0, cache_creation_input_tokens: 0
    } }
  }));
  fs.writeFileSync(f.transcript, rows.map(row => JSON.stringify(row)).join('\n'));
  const tokens = { input: 10, output: 2, cacheRead: 100, cacheWrite: 0 };
  f.options.runTokscale = async () => ({ entries: [{ client: 'claude', model, sessionId: 'session', ...tokens, cost: 0.24, messageCount: 2 }] });
  f.options.runGraph = async () => ({ contributions: [{ date: today, clients: [{ client: 'claude', modelId: model, tokens, cost: 0.24, messages: 2 }] }] });
}

test('Claude: the first collector update reconciles current and past usage without configuration', async t => {
  const f = fixture(t);
  nativeSession(f);
  f.add();
  f.add({ time: at(3, 1) });
  f.add({ time: at(2) });
  const updates = [];
  const runtime = startCollector({
    ...f.options, watchEnabled: false, anchorPersistenceEnabled: false, sessionActivityPolling: false,
    dailyHistoryArchiveEnabled: false, onUpdate: summary => { updates.push(summary); }
  });
  try {
    await runtime.whenIdle();
    assert.equal(updates.length, 1);
    assert.equal(updates[0].today.totalTokens, 224);
    assert.equal(updates[0].month.totalTokens, 336);
    assert.equal(updates[0].history.daily.find(d => d.date === localTodayKey(at(2))).tokens, 112);
  } finally {
    runtime.stop();
  }
});

test('Claude: an unscoped injected scan does not import the host ledger', async t => {
  const { add, options } = fixture(t);
  add();
  t.mock.method(os, 'homedir', () => options.homeDir);
  const result = await collectUsageOnce({ ...options, homeDir: undefined });
  assert.equal(result.today.totalTokens, 0);
});

test('Claude: reconcile served-model proxy requests once, preserving native sessions and watch deltas', async t => {
  const f = fixture(t);
  nativeSession(f);
  f.add(); // final block of the split response
  f.add({ time: at(3, 1), input: 20, write: 5 }); // transcript usage was zero
  f.add({ time: at(3, 2), served: 'background-model', input: 5 }); // no transcript
  let anchor;
  const result = await collectUsageOnce({ ...f.options, onAnchorComputed: x => {
    anchor = { dateKey: today, ...x.windowsPeriods, todayPartitions: x.todayPartitions };
  } });
  for (const period of [result.today, result.month, result.allTime]) {
    assert.equal(period.clientModels.claude[model], 239);
    assert.equal(period.clientModels.claude['background-model'], 107);
    assert.equal(period.totalTokens, 346);
    assert.equal(period.costUsd.toFixed(2), '0.92');
    assert.equal(period.sessions['claude:session'].totalTokens, 112);
    assert.equal(Object.keys(period.sessions).length, 1);
  }
  assert.equal(result.history.daily.find(d => d.date === today).tokens, 346);
  assert.equal(result.history.daily.find(d => d.date === today).messages, 2);
  assert.equal(anchor.allTime.totalTokens, 112);
  assert.doesNotMatch(JSON.stringify(result), /local-only-|requested-name|cc-switch\.db/);
  const warm = await collectUsageOnce({ ...f.options, targetClients: ['claude'], todayOnlyAnchor: anchor });
  assert.equal(warm.allTime.totalTokens, 346);
  assert.equal(warm.today.costUsd, result.today.costUsd);
});

test('Claude: proxy-only history uses local days, fixed ranges and model pricing without archived residue', async t => {
  const { add, options } = fixture(t);
  add({ time: at(2) });
  add({ time: at(0) }); // previous month
  add({ time: at(3) });
  const archive = { path: path.join(options.homeDir, 'history.json') };
  const config = { ...options, nativeRangesEnabled: true, dailySessionSyncEnabled: true,
    dailyHistoryArchiveEnabled: true, dailyHistoryArchiveOptions: archive,
    runTokscaleWindows: async ({ windows }) => Object.fromEntries(windows.map(w => [w.name, { entries: [] }])) };
  const result = await collectUsageOnce(config);
  assert.equal(result.today.totalTokens, 112);
  assert.equal(result.month.totalTokens, 224);
  assert.equal(result.allTime.totalTokens, 336);
  assert.equal(result.nativeRanges.yesterday.totalTokens, 112);
  assert.equal(result.nativeRanges.last7.totalTokens, 336);
  assert.equal(result.dailySessionPeriods[localTodayKey(at(2))].totalTokens, 112);
  assert.equal(result.history.daily.find(d => d.date === localTodayKey(at(2))).perClient.claude.tokens, 112);
  const disabled = await collectUsageOnce({ ...config, env: { TOKEN_MONITOR_CLAUDE_CC_SWITCH: '0' } });
  assert.equal(disabled.allTime.totalTokens, 0);
  assert.equal(disabled.history?.daily.some(d => d.tokens > 0) || false, false);
});

test('Claude: ignore disabled, untracked, imported, malformed, failed, future and non-Claude requests', async t => {
  const { options, add, db } = fixture(t);
  add({ app: 'codex' });
  add({ source: 'claude_session' });
  add({ status: 429 });
  add({ time: at(4) });
  add({ input: -2 });
  add({ input: null });
  add({ semantics: 1 });
  add({ served: '__proto__' });
  add({ served: 'unpriced', app: 'claude' });
  options.lookupModelPricing = async () => ({ pricing: null });
  const result = await collectUsageOnce(options);
  assert.equal(result.today.totalTokens, 112);
  assert.equal(result.today.unpricedTokens, 112);
  assert.equal(result.today.costUsd, 0);
  const enabled = { TOKEN_MONITOR_CLAUDE_CC_SWITCH: '1' };
  assert.equal((await collectUsageOnce({ ...options, env: enabled })).today.totalTokens, 112);
  for (const override of [{ env: { TOKEN_MONITOR_CLAUDE_CC_SWITCH: '0' } }, { clients: 'pi' }, { clients: 'pi', env: enabled }]) {
    assert.equal((await collectUsageOnce({ ...options, ...override })).today.totalTokens, 0);
  }
  db.exec('DROP TABLE proxy_request_logs');
  assert.equal((await collectUsageOnce(options)).today.totalTokens, 0);
});

test('Claude: identical counts are a multiset, and an unreadable native transcript is not proof of missing usage', async t => {
  const f = fixture(t);
  nativeSession(f);
  f.add();
  f.add();
  assert.equal((await collectUsageOnce(f.options)).today.totalTokens, 224);
  fs.unlinkSync(f.transcript);
  assert.equal((await collectUsageOnce(f.options)).today.totalTokens, 112);
});

test('Claude: a late transcript replaces proxy usage without losing an independent request or repricing native usage', async t => {
  const f = fixture(t);
  f.add();
  f.add({ time: at(3, 5) }); // same counters but outside the matching interval
  f.add({ time: at(2) });
  let anchor, baseline;
  const first = await collectUsageOnce({
    ...f.options,
    onAnchorComputed: x => { anchor = { dateKey: today, ...x.windowsPeriods, todayPartitions: x.todayPartitions }; },
    onHistoryBaseline: graph => { baseline = graph; }
  });
  assert.equal(first.allTime.totalTokens, 336);
  nativeSession(f);
  const second = await collectUsageOnce({
    ...f.options, includeHistory: false, historyBaseline: baseline, todayOnlyAnchor: anchor, targetClients: ['claude'],
    pricingRevision: 'new-price', lookupModelPricing: async () => ({ pricing: { ...rate, inputCostPerToken: 0.02 } })
  });
  assert.equal(second.today.totalTokens, 224);
  assert.equal(second.today.costUsd.toFixed(2), '0.58');
  assert.equal(second.allTime.totalTokens, 336);
  assert.equal(second.history.daily.find(d => d.date === today).tokens, 224);
  assert.equal(second.history.daily.find(d => d.date === localTodayKey(at(2))).tokens, 112);
});

test('Claude: ledger failure leaves the native scan intact and never creates a missing database', async t => {
  const f = fixture(t);
  nativeSession(f);
  f.db.exec('DROP TABLE proxy_request_logs');
  const warnings = [];
  const result = await collectUsageOnce({ ...f.options, logger: text => warnings.push(text) });
  assert.equal(result.today.totalTokens, 112);
  assert.equal(result.history.daily.find(d => d.date === today).tokens, 112);
  assert.ok(warnings.some(text => text.includes('CC Switch usage unavailable')));
  const homeDir = path.join(f.options.homeDir, 'empty');
  fs.mkdirSync(path.join(homeDir, '.cc-switch'), { recursive: true });
  await collectUsageOnce({ ...f.options, homeDir });
  assert.deepEqual(fs.readdirSync(path.join(homeDir, '.cc-switch')), []);
});
