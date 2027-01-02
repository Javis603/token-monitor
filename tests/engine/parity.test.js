'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { verifyClients } = require('./clients');
const fixtures = require('./fixtures');
const { KNOWN_CLIENTS } = require('../../src/shared/clientTracking');
const { tokscaleClientFilter } = require('../../src/shared/collector');

const manifest = fs.readFileSync(path.resolve(__dirname, '../../engine/Cargo.toml'), 'utf8');
const workspaceVersion = manifest.match(/^version = "([^"]+)"/m)[1];
// Accepted TM_ENGINE_REFERENCE_BIN versions from before the 4.30.0 additions.
const OLDER_REFERENCES = ['4.27.1', '4.29.0'];
const candidate = fixtures.parityBinary();
const group = 'client,workspace,session,model';
const filters = tokscaleClientFilter(KNOWN_CLIENTS);

function writeFamily(home) {
  const dir = path.join(home, '.codex/sessions/2026/10/10');
  fs.mkdirSync(dir, { recursive: true });
  const parent = '01a00000-0000-7000-8000-00000000aaaa';
  const child = '01a12100-0000-7000-8000-00000000cccc';
  for (const id of [parent, child]) {
    const source = id === parent ? 'vscode' : { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } };
    const usage = { input_tokens: id === parent ? 30 : 10, output_tokens: 4 };
    const rows = [
      ['session_meta', { id, source, model_provider: 'openai', cwd: '/repo' }],
      ['turn_context', { model: 'gpt-5.2', cwd: '/repo' }],
      ['event_msg', { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } }]
    ].map(([type, payload], index) => JSON.stringify({ timestamp: '2026-10-10T12:00:0' + index + 'Z', type, payload }));
    fs.writeFileSync(path.join(dir, 'rollout-2026-10-10T12-00-00-' + id + '.jsonl'), rows.join('\n') + '\n');
  }
}

// The pinned 4.27.1 parser emitted the fixture's raw inclusive Fx counters.
// Check those exact values before removing only the known overlap from the
// reference row and its rollups. The candidate is always compared as emitted.
function normalizeLegacyFx(row, totals) {
  assert.deepEqual([row.input, row.output, row.cacheRead, row.cacheWrite, row.reasoning], [1200, 340, 500, 80, 60]);
  const cached = row.cacheRead + row.cacheWrite;
  row.input -= cached;
  row.output -= row.reasoning;
  totals.input -= cached;
  totals.output -= row.reasoning;
  return cached + row.reasoning;
}

// Elapsed scan time and graph generation time vary between invocations.
// Compare all accounting values, including session timestamps and durations.
function byValue(a, b) {
  return JSON.stringify(a).localeCompare(JSON.stringify(b));
}

function comparable(text, version = workspaceVersion) {
  const legacy = version === '4.27.1';
  const result = JSON.parse(text);
  delete result.meta?.generatedAt;
  // Source rows within a day come from a Rust HashMap. Keep calendar order.
  if (result.meta?.version) {
    assert.equal(result.meta.version, version);
    delete result.meta.version;
  }
  for (const day of result.contributions || []) {
    if (legacy) {
      for (const row of day.clients.filter(row => row.client === 'fx')) {
        const overlap = normalizeLegacyFx(row.tokens, day.tokenBreakdown);
        day.totals.tokens -= overlap;
        result.summary.totalTokens -= overlap;
        result.years.find(year => year.year === day.date.slice(0, 4)).totalTokens -= overlap;
      }
    }
    day.clients.sort(byValue);
  }
  for (const report of result.windows ? Object.values(result.windows) : [result]) {
    delete report.processingTimeMs;
    if (Array.isArray(report.entries)) {
      const reasoning = report.entries.reduce((sum, row) => sum + row.reasoning, 0);
      // Only the original 4.27.1 reference predates the additive summary field.
      if (legacy) {
        assert.equal(report.totalReasoning, undefined);
        report.totalReasoning = reasoning;
        const totals = { input: report.totalInput, output: report.totalOutput };
        for (const row of report.entries.filter(row => row.client === 'fx')) normalizeLegacyFx(row, totals);
        report.totalInput = totals.input;
        report.totalOutput = totals.output;
      }
      assert.equal(report.totalReasoning, reasoning);
    }
    for (const key of ['entries', 'sessions', 'workspaces']) {
      report[key]?.sort(byValue);
    }
  }
  return result;
}

test('graph discovers MCP names only in the requested home', { skip: !candidate && 'no prepared engine' }, t => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tm-graph-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const alternate = path.join(home, 'alternate');
  for (const [root, name] of [[home, 'host'], [alternate, 'alternate']]) {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', '.mcp.json'), JSON.stringify({ mcpServers: { [name]: {} } }));
  }
  const result = spawnSync(candidate, ['--offline', 'graph', '--client', 'codex', '--home', alternate, '--no-spinner'], {
    env: fixtures.hermeticEnv(home), encoding: 'utf8', timeout: 30000
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).mcpServers, ['alternate']);
});

test('tm-engine executable contracts', { skip: !candidate && 'no prepared engine' }, async t => {
  const reference = process.env.TM_ENGINE_REFERENCE_BIN;
  let referenceVersion = workspaceVersion;
  const binaries = [candidate];
  if (reference) binaries.push(path.resolve(reference));
  const indices = binaries.map((_, index) => index);
  const home = fixtures.writeFixtureHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  writeFamily(home);
  const env = fixtures.hermeticEnv(home);
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => /^(HOME|USERPROFILE|APPDATA|SystemRoot|XDG_.*|TOKSCALE_(CONFIG_DIR|PRICING_CACHE_ONLY)|.*_PROXY)$/i.test(key)));
  const configs = indices.map(index => {
    const dir = path.join(home, 'binary-' + index);
    fs.cpSync(env.TOKSCALE_CONFIG_DIR, dir, { recursive: true });
    return dir;
  });
  function run(index, args, extra = {}) {
    const file = binaries[index];
    // Give both programs exactly the same paths (even in warnings), but never
    // let one program populate the other program's cache.
    const active = path.join(home, 'active');
    fs.renameSync(configs[index], active);
    const result = spawnSync(file, args, {
      cwd: home, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
      env: { ...clean, TZ: 'UTC', NO_COLOR: '1', PATH: home, TOKSCALE_CONFIG_DIR: active, ...extra }
    });
    fs.renameSync(active, configs[index]);
    assert.ifError(result.error);
    assert.equal(result.signal, null, file + ' ' + args.join(' '));
    return result;
  }
  function compare(args, status = 0, format = 'json', extra) {
    const results = indices.map(index => run(index, args, extra));
    const [a, b] = results;
    for (const r of results) assert.equal(r.status, status, args.join(' ') + '\n' + r.stderr + r.stdout.slice(0, 200));
    if (format === 'text') {
      if (b) {
        assert.equal(b.stdout, a.stdout);
        assert.equal(b.stderr, a.stderr);
      }
      return a.stdout;
    }
    const expected = comparable(a.stdout);
    if (b) assert.deepEqual(comparable(b.stdout, referenceVersion), expected, args.join(' '));
    return expected;
  }

  await t.test('advertised client catalog, fork-only filters, capabilities and version', () => {
    const catalog = verifyClients(candidate);
    assert.equal(catalog.size, 71); // 69 parsers, 9router alias, synthetic meta-client.
    for (const client of ['sable', 'codeaf', 'vllm']) {
      assert.ok(catalog.has(client));
      assert.ok(!filters.split(',').includes(client));
    }
    assert.equal(filters.split(',').length, 52);
    for (const index of indices) {
      const help = run(index, ['--help']);
      assert.equal(help.status, 0);
      for (const flag of ['--window', '--group-by', '--offline', '--bucket-timezone', '--no-spinner', '--home']) {
        assert.ok(help.stdout.includes(flag), flag);
      }
      const version = run(index, ['--version']).stdout.trim();
      if (index) {
        referenceVersion = version.replace(/^(?:tokscale|tm-engine) /, '');
        assert.ok([...OLDER_REFERENCES, workspaceVersion].includes(referenceVersion), version);
        const expected = new Set(catalog);
        if (referenceVersion === '4.27.1') expected.delete('sable');
        if (OLDER_REFERENCES.includes(referenceVersion)) for (const client of ['codeaf', 'vllm']) expected.delete(client);
        assert.deepEqual(verifyClients(binaries[index]), expected);
      } else assert.equal(version, 'tm-engine ' + workspaceVersion);
      assert.equal(run(index, ['--json', '--client', 'bad-client']).status, 2);
      assert.equal(run(index, ['--json', '--window', 'invalid']).status, 1);
    }
    for (const client of ['catpaw', 'qodercn']) {
      assert.ok(filters.split(',').includes(client));
      compare(['--offline', '--json', '--client', client, '--home', home]);
    }
  });

  const report = ['--offline', '--json', '--group-by', group, '--client', filters, '--bucket-timezone', 'UTC', '--no-spinner'];
  await t.test('all 52 filters, session parents, timing and warm source shards', () => {
    const cold = compare(report);
    assert.ok(cold.sessions.some(row => row.parentSessionId), JSON.stringify(cold.sessions.filter(x => x.client === 'codex')));
    assert.equal(cold.entries.find(e => e.client === 'omp').performance.totalDurationMs, 2500);
    for (const dir of configs) {
      const shards = fs.readdirSync(path.join(dir, 'cache/source-message-cache-v2'), { recursive: true });
      assert.ok(shards.some(file => file.endsWith('.bin')));
    }
    assert.deepEqual(compare(report), cold);
  });
  await t.test('one scan with 3 and 33 inclusive date windows and explicit home', () => {
    const windows = ['today:2026-10-10:2026-10-10', 'month:2026-10-01:2026-10-31', 'allTime::'];
    for (const count of [3, 33]) {
      const data = compare([...report, '--home', home, ...windows.flatMap(w => ['--window', w])]);
      assert.equal(data.schemaVersion, 1);
      assert.equal(Object.keys(data.windows).length, count);
      assert.ok(data.windows.today.totalInput > 0);
      assert.ok(data.windows.allTime.totalInput > data.windows.month.totalInput);
      if (count === 33) assert.deepEqual(data.windows.day10, data.windows.today);
      else for (let day = 1; day <= 30; day++) {
        const date = '2026-10-' + String(day).padStart(2, '0');
        windows.push('day' + day + ':' + date + ':' + date);
      }
    }
  });
  await t.test('daily history graph across the complete filter set', () => {
    const graph = compare(['--offline', 'graph', '--client', filters, '--bucket-timezone', 'UTC', '--home', home, '--no-spinner']);
    assert.ok(graph.summary.activeDays > 1);
  });
  for (const contract of fixtures.applicableTokenContracts()) {
    await t.test('accounting contract for ' + contract.client, () => {
      const result = compare(['--json', '--client', contract.scanClient || contract.client, '--group-by', 'client,session,model', '--no-spinner']);
      fixtures.assertTokenContract(result, contract);
    });
  }
  await t.test('DSH, offline pricing, custom price authority and missing-model exit', () => {
    const dsh = ['--offline', '--json', '--client', 'dsh'];
    const usage = compare(dsh);
    fixtures.assertExpected(usage);
    assert.equal(usage.totalReasoning, 23);
    const pricing = ['--offline', 'pricing', 'deepseek-reasoner', '--json', '--no-spinner'];
    compare(['--offline', 'pricing', 'tm-unknown-model', '--json'], 1);
    for (const dir of configs) fs.writeFileSync(path.join(dir, 'custom-pricing.json'), JSON.stringify({
      models: { 'deepseek-reasoner': { input_cost_per_million_tokens: 2, output_cost_per_million_tokens: 8 } }
    }));
    compare(pricing);
    compare(['--offline', 'pricing', 'list-overrides', '--json']);
    assert.ok(compare(dsh).totalCost > 0);
  });
  await t.test('TOKSCALE_EXTRA_DIRS and --home isolation', () => {
    const dir = path.join(home, 'relocated');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'test.jsonl'), JSON.stringify({
      type: 'assistant', sessionId: 'extra', uuid: 'extra-1', timestamp: '2026-10-10T12:01:00Z',
      message: { id: 'msg_1', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 71, output_tokens: 19 } }
    }) + '\n');
    const args = ['--offline', '--json', '--client', 'claude'];
    const extra = { TOKSCALE_EXTRA_DIRS: 'claude:' + dir };
    assert.equal(compare(args, 0, 'json', extra).totalInput, 71);
    assert.equal(compare([...args, '--home', home], 0, 'json', extra).totalInput, 0);
  });
  for (const [name, verify] of [
    ['Cursor flags, Buddy timing, DSH models, metadata and warm Qoder scans', fixtures.verifyAdditionalContracts],
    ['Codex output rate', fixtures.verifyCodexOutputRateContract],
    ['Kimi native and untimed turns', fixtures.verifyKimiTimingContracts],
    ['report timezone and saved settings', fixtures.verifyReportTimezoneContract],
    ['compressed Claude history', fixtures.verifyClaudeCompressedTranscript],
    ['Goose ledger and WAL', fixtures.verifyGooseScannerContract],
    ['Vibe journal and archive', fixtures.verifyVibeArchiveContract]
  ]) {
    await t.test(name + ' passes the shipped contract', () => {
      for (const file of binaries) verify(file);
    });
  }
  await t.test('Cursor status, stored-only sync, import and logout in an empty account store', () => {
    compare(['cursor', 'status'], 0, 'text');
    compare(['cursor', 'sync', '--json', '--stored-only', '--billing-since', '2026-01-01'], 1);
    if (process.platform === 'darwin') compare(['cursor', 'import-desktop'], 1, 'text');
    else for (const index of indices) {
      // Windows gained the import in 4.30.0; older references reject the subcommand.
      const supported = process.platform === 'win32' && !(index && OLDER_REFERENCES.includes(referenceVersion));
      assert.equal(run(index, ['cursor', 'import-desktop']).status, supported ? 1 : 2);
    }
    compare(['cursor', 'logout'], 0, 'text');
  });
  await t.test('Antigravity discovery without a running server and budget validation', () => {
    for (const index of indices) {
      const result = run(index, ['antigravity', 'sync', '--budget-ms', '25000', '--help']);
      assert.equal(result.status, 0);
      assert.match(result.stdout, /--budget-ms/);
      assert.equal(run(index, ['antigravity', 'sync', '--budget-ms', '0']).status, 2);
    }
    if (process.platform === 'win32') return;
    // Process discovery cannot run with this PATH, so success proves that the
    // sync ended before it.
    const sync = ['antigravity', 'sync', '--budget-ms', '25000'];
    const settled = run(0, sync);
    assert.equal(settled.status, 0, settled.stderr);
    assert.match(settled.stdout, /No Antigravity conversation needs an RPC sync/);
    const conversations = path.join(home, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(conversations, { recursive: true });
    fs.writeFileSync(path.join(conversations, 'encoded.pb'), 'encoded');
    compare(sync, 1, 'text');
    fs.rmSync(path.dirname(conversations), { recursive: true });
  });
  await t.test('Amp missing executable and partial export preserve counts and exit status', () => {
    const args = ['amp', 'sync', '--json', '--timeout', '2'];
    compare(args, 1);
    if (process.platform === 'win32') return;
    fs.writeFileSync(path.join(home, 'amp'), `#!/bin/sh
case "$1:$2:$3" in
  threads:list:*) echo '[{"id":"T-ok","updated":"1"},{"id":"T-bad","updated":"1"}]' ;;
  threads:export:T-ok) echo '{"id":"T-ok","messages":[]}' ;;
  *) echo 'failed to export' >&2; exit 1 ;;
esac
`, { mode: 0o700 });
    const partial = compare(args, 1);
    assert.equal(partial.exported, 1);
    assert.equal(partial.failed, 1);
    assert.equal(partial.complete, false);
  });
});
