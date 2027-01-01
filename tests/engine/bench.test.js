'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { generate, options, stats, compare, checkParity } = require('../../scripts/engine/bench');

const cli = require.resolve('../../scripts/engine/bench');
const smoke = options(['--preset', 'smoke']).workload;

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('presets and overrides describe exact sizes, session counts and tick counts', () => {
  for (const [name, sessions, todaySessions, activeBytes, ticks] of [
    ['smoke', 6, 2, 4096, 3], ['small', 50, 5, 102400, 10],
    ['medium', 500, 50, 102400, 10], ['large', 2000, 200, 200 * 1024 ** 2, 10]
  ]) {
    const w = options(['--preset', name]).workload;
    assert.deepEqual([w.sessions, w.todaySessions, w.activeBytes, w.ticks], [sessions, todaySessions, activeBytes, ticks]);
  }
  const custom = options(['--active-mib', '0.5', '--ticks', '1']).workload;
  assert.equal(custom.activeBytes, 524288);
  assert.equal(custom.ticks, 1);
  for (const args of [['--preset', 'constructor'], ['--ticks', '0'], ['--ticks', '1.5'], ['--active-mib', 'NaN']]) {
    assert.throws(() => options(args));
  }
});

test('seeded Codex files repeat byte for byte and preserve separate cache and reasoning buckets', t => {
  const dir = sandbox(t);
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const data = generate([a], smoke);
  const copy = generate([b], smoke);
  const sessions = fs.readdirSync(a, { recursive: true }).filter(file => file.endsWith('.jsonl'));
  assert.equal(sessions.length, 6);
  const active = sessions.find(file => file.endsWith('000000000000.jsonl'));
  assert.equal(fs.statSync(path.join(a, active)).size, smoke.activeBytes);
  assert.deepEqual(data.cold, {
    today: { input: 215, cachedInput: 312, output: 485, reasoning: 71, messages: 2 },
    month: { input: 459, cachedInput: 531, output: 818, reasoning: 316, messages: 4 },
    allTime: { input: 794, cachedInput: 873, output: 1091, reasoning: 486, messages: 6 }
  });
  const ticks = [data.append(), data.append(), data.append()];
  assert.deepEqual(ticks, [
    { input: 444, cachedInput: 496, output: 544, reasoning: 150, messages: 3 },
    { input: 622, cachedInput: 608, output: 724, reasoning: 317, messages: 4 },
    { input: 834, cachedInput: 690, output: 872, reasoning: 407, messages: 5 }
  ]);
  assert.deepEqual(ticks, [copy.append(), copy.append(), copy.append()]);
  for (const file of sessions) {
    const text = fs.readFileSync(path.join(a, file), 'utf8');
    assert.equal(text, fs.readFileSync(path.join(b, file), 'utf8'));
    const rows = text.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(rows.some(r => r.payload.type === 'function_call_output' && r.payload.output.length));
    const sum = {};
    for (const { payload } of rows.filter(r => r.payload.type === 'token_count')) {
      const { last_token_usage: last, total_token_usage: total } = payload.info;
      assert.equal(last.total_tokens, last.input_tokens + last.output_tokens);
      for (const [key, n] of Object.entries(last)) sum[key] = (sum[key] || 0) + n;
      assert.deepEqual(total, sum);
    }
  }
});

test('nearest-rank percentiles and comparison use A as the baseline', () => {
  assert.deepEqual(stats([7]), { min: 7, p50: 7, p95: 7, mean: 7, max: 7 });
  assert.deepEqual(stats([9, 8, 1, 3, 10, 7, 4, 2, 5, 6]), { min: 1, p50: 5, p95: 10, mean: 5.5, max: 10 });
  assert.deepEqual(compare(10, 5), { a: 10, b: 5, speedup: 2, speedupPercent: 100 });
  assert.equal(compare(5, 10).speedupPercent, -50);
});

test('parity rejects a mismatch in any bucket even when report totals still match', () => {
  const expected = { input: 4, cachedInput: 3, output: 2, reasoning: 1, messages: 1 };
  const row = { input: 4, cacheRead: 3, output: 2, reasoning: 1, messageCount: 1 };
  const totals = { totalInput: 4, totalCacheRead: 3, totalOutput: 2, totalMessages: 1 };
  for (const key of Object.keys(row)) {
    const entries = [{ ...row, [key]: row[key] + 1 }];
    assert.throws(() => checkParity('tick 1', { entries, ...totals }, expected), /tick 1: parity mismatch/);
  }
  assert.throws(() => checkParity('cold', { entries: [row], ...totals, totalInput: 3 }, expected), /totals.input/);
});

function run(dir, ...args) {
  const env = {
    ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, TM_ENGINE_BIN: path.join(dir, 'engine A'),
    TOKSCALE_EXTRA_DIRS: 'must not leak', CODEX_HOME: 'must not leak'
  };
  const result = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('tm-engine-bench-')), []);
  return result;
}

test('--help skips engine lookup with an invalid TM_ENGINE_BIN', t => {
  const dir = sandbox(t);
  const result = run(dir, '--help');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--compare/);
  assert.match(result.stdout, /Offline/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

// Executed as a separate Node program. Derive results independently from each
// session's last cumulative snapshot and the number of token_count events.
function stubMain() {
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const { HOME, TOKSCALE_CONFIG_DIR } = process.env;
  assert.equal(process.env.TOKSCALE_EXTRA_DIRS, undefined);
  assert.equal(process.env.CODEX_HOME, undefined);
  assert.equal(path.dirname(TOKSCALE_CONFIG_DIR), HOME);
  const args = process.argv.slice(2);
  if (args.includes('--version')) return console.log('tm-engine stub');
  assert.ok(args.includes('--offline'));
  assert.equal(args[args.indexOf('--home') + 1], HOME);
  const cold = args.includes('--window');
  assert.equal(fs.existsSync(TOKSCALE_CONFIG_DIR), !cold);
  fs.mkdirSync(TOKSCALE_CONFIG_DIR, { recursive: true });
  const name = path.basename(process.argv[1]);
  fs.appendFileSync(path.join(__dirname, 'calls'), JSON.stringify({ name, HOME }) + '\n');
  if (name === 'interrupt') {
    process.kill(process.ppid, 'SIGINT');
    return setInterval(() => {}, 1000);
  }

  function report(since, until) {
    const entries = [];
    for (const file of fs.readdirSync(HOME, { recursive: true })) {
      if (!file.endsWith('.jsonl')) continue;
      const rows = fs.readFileSync(path.join(HOME, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const day = rows[0].timestamp.slice(0, 10);
      if (day < since || (until && day > until)) continue;
      const events = rows.filter(row => row.payload.type === 'token_count');
      const u = events.at(-1).payload.info.total_token_usage;
      entries.push({
        input: u.input_tokens - u.cached_input_tokens, cacheRead: u.cached_input_tokens,
        output: u.output_tokens - u.reasoning_output_tokens, reasoning: u.reasoning_output_tokens,
        messageCount: events.length
      });
    }
    const sum = key => entries.reduce((n, row) => n + row[key], 0);
    return {
      entries, totalInput: sum('input'), totalCacheRead: sum('cacheRead'),
      totalOutput: sum('output'), totalMessages: sum('messageCount')
    };
  }

  if (cold) {
    const windows = {};
    for (const [i, arg] of args.entries()) {
      if (arg !== '--window') continue;
      const [key, since, until] = args[i + 1].split(':');
      windows[key] = report(since, until);
    }
    if (name === 'bad-cold') windows.month.totalMessages++;
    console.log(JSON.stringify({ schemaVersion: 1, windows }));
  } else {
    const result = report(args[args.indexOf('--since') + 1], args[args.indexOf('--until') + 1]);
    if (name === 'bad-warm' && result.totalMessages === 4) result.entries[0].reasoning++;
    console.log(JSON.stringify(result));
  }
}

function stub(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/usr/bin/env node\n(' + stubMain.toString() + ')();\n', { mode: 0o755 });
  return file;
}

const posix = { skip: process.platform === 'win32' && 'stub requires executable shebangs' };

test('smoke JSON and file reports agree, with separate caches and alternating scan order', posix, t => {
  const dir = sandbox(t);
  stub(dir, 'engine A');
  const b = stub(dir, 'B');
  const out = path.join(dir, 'out.json');
  const result = run(dir, '--preset', 'smoke', '--compare', b, '--json', '--out', out);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report, JSON.parse(fs.readFileSync(out, 'utf8')));
  assert.equal(report.schemaVersion, 1);
  assert.deepEqual(report.workload, smoke);
  assert.equal(report.machine.node, process.version);
  assert.ok(report.parentPeakRssBytes > 0);
  assert.equal(report.expected.ticks.length, 3);
  assert.equal(report.runs.length, 2);
  for (const { engine, cold, ticks, warmMs } of report.runs) {
    assert.match(engine.sha256, /^[0-9a-f]{64}$/);
    assert.equal(engine.version, 'tm-engine stub');
    assert.equal(ticks.length, 3);
    assert.deepEqual(warmMs, stats(ticks.map(tick => tick.wallMs)));
    for (const sample of [cold, ...ticks]) {
      assert.ok(sample.wallMs >= sample.parseMs && sample.parseMs >= 0);
      assert.ok(sample.stdoutMs >= 0 && sample.bytes > 0);
      assert.ok(sample.childPeakRssBytes === null || sample.childPeakRssBytes > 0);
    }
  }
  assert.ok(report.comparison.warmP50.speedup > 0);
  const calls = fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(calls.map(c => c.name.at(-1)).join(''), 'ABBAABBA');
  assert.equal(new Set(calls.map(c => c.HOME)).size, 2);
  for (const call of calls) assert.ok(!fs.existsSync(call.HOME));
});

test('cold month and intermediate tick regressions fail loudly and clean up', posix, t => {
  const dir = sandbox(t);
  for (const [name, reason] of [['bad-cold', /cold month: parity mismatch in totals.messages/],
    ['bad-warm', /tick 2: parity mismatch in entries.reasoning/]]) {
    const result = run(dir, '--preset', 'smoke', '--engine', stub(dir, name), '--json');
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, reason);
    assert.equal(result.stdout, '');
  }
});

test('SIGINT stops a running child and cleans up its temporary home', posix, t => {
  const dir = sandbox(t);
  const result = run(dir, '--preset', 'smoke', '--engine', stub(dir, 'interrupt'));
  assert.equal(result.status, 130, result.stderr);
});
