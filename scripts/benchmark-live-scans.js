// @ts-check
'use strict';

// macOS /usr/bin/time measures the child, including its worker threads.
// Give each policy a separate warm cache and the exact same growing files.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolvePrepared } = require('./engine/ensure');
const { liveScanEnvironment } = require('../src/shared/tokscaleProcess');

const [client = 'codex', count = '1000', events = '80'] = process.argv.slice(2);
const sessions = Number(count);
const turns = Number(events);
assert.ok(client === 'codex' || client === 'claude');
assert.ok(Number.isSafeInteger(sessions) && sessions > 0 && Number.isSafeInteger(turns) && turns > 0);
const selected = resolvePrepared({ override: '' });
assert.equal(selected.source, 'cache', 'Run npm run ensure:engine to prepare a signed build');
const bin = process.env.TOKSCALE_BENCH_BINARY || selected.path;
assert.equal(createHash('sha256').update(fs.readFileSync(bin)).digest('hex'),
  createHash('sha256').update(fs.readFileSync(selected.path)).digest('hex'), 'Use a copy of the signed engine');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-live-scan-'));
const dir = client === 'codex' ? path.join(home, '.codex', 'sessions') : path.join(home, '.claude', 'projects', 'bench');
const day = new Date().toISOString().slice(0, 10);
const midnight = Date.parse(day);
const usage = { input_tokens: 110, output_tokens: 12, total_tokens: 122 };

/** @param {number} i */
function sessionId(i) {
  return i.toString(16).padStart(8, '0') + '-1234-1234-1234-000000000000';
}

/** @param {number} i @param {number} turn */
function record(i, turn) {
  const id = sessionId(i);
  const timestamp = new Date(midnight - (i % 50) * 86400000 + turn * 1000).toISOString();
  if (client === 'claude') {
    if (!turn) return '';
    return JSON.stringify({ type: 'assistant', timestamp, sessionId: id, uuid: id + turn,
      message: { id: id + turn, role: 'assistant', model: 'claude-sonnet-4-5', usage } }) + '\n';
  }
  if (!turn) {
    return JSON.stringify({ timestamp, type: 'session_meta', payload: { id, cwd: '/tmp/test' } }) + '\n'
      + JSON.stringify({ timestamp, type: 'turn_context', payload: { model: 'gpt-5.4' } }) + '\n';
  }
  return JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 110 * turn, output_tokens: 12 * turn, total_tokens: 122 * turn },
    last_token_usage: usage
  } } }) + '\n';
}

/** @param {number} i */
function file(i) {
  return path.join(dir, (client === 'codex' ? 'rollout-' + day + 'T00-00-00-' : '') + sessionId(i) + '.jsonl');
}

/** @param {NodeJS.ProcessEnv} env */
function scan(env) {
  const result = spawnSync('/usr/bin/time', ['-lp', bin, '--offline', '--bucket-timezone', 'UTC',
    '--json', '--client', client, '--group-by', 'client,workspace,session,model', '--since', day, '--until', day],
  { env, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const report = JSON.parse(result.stdout);
  delete report.processingTimeMs;
  for (const key of ['entries', 'sessions', 'workspaces']) {
    assert.ok(Array.isArray(report[key]));
    report[key] = report[key].map(row => JSON.stringify(row)).sort();
  }
  const elapsed = Number(result.stderr.match(/^real\s+([.\d]+)/m)?.[1]);
  const cpu = Number(result.stderr.match(/^user\s+([.\d]+)/m)?.[1]) + Number(result.stderr.match(/^sys\s+([.\d]+)/m)?.[1]);
  const rss = Number(result.stderr.match(/(\d+)\s+maximum resident set size/)?.[1]) / 1048576;
  assert.ok(Number.isFinite(elapsed + cpu + rss));
  return { report, elapsed, cpu, rss };
}

try {
  const common = { HOME: home, PATH: '/usr/bin:/bin', LC_ALL: 'C', TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1',
    TOKSCALE_PRICING_CACHE_ONLY: '1' };
  // On macOS the scanner ignores XDG_CONFIG_HOME for its source cache.
  const baselineDir = path.join(home, 'default');
  const liveDir = path.join(home, 'live');
  const baseline = { ...common, TOKSCALE_CONFIG_DIR: baselineDir };
  const live = liveScanEnvironment({ ...common, TOKSCALE_CONFIG_DIR: liveDir });
  assert.ok(process.platform === 'darwin' && live.RAYON_NUM_THREADS,
    'This benchmark requires macOS /usr/bin/time and a Mac where the Live scan policy applies');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < sessions; i++) {
    fs.writeFileSync(file(i), Array.from({ length: turns + 1 }, (_, turn) => record(i, turn)).join(''));
  }
  console.log({ client, sessions, turns, cores: os.availableParallelism(), liveThreads: live.RAYON_NUM_THREADS });
  console.log('round policy CPU(s) elapsed(s) peakRSS(MiB)');
  for (let i = 0; i <= 10; i++) {
    if (i) fs.appendFileSync(file(0), record(0, turns + i));
    const order = i % 2 ? [baseline, live] : [live, baseline];
    const [a, b] = order.map(scan);
    assert.deepEqual(a.report, b.report);
    const expected = Math.ceil(sessions / 50) * turns + i;
    assert.equal(a.report.totalInput, expected * usage.input_tokens);
    assert.equal(a.report.totalOutput, expected * usage.output_tokens);
    if (!i) {
      // Reject a shared or cold-cache run before reporting any timings.
      for (const root of [baselineDir, liveDir]) {
        const cache = path.join(root, 'cache');
        const files = fs.existsSync(cache) ? fs.readdirSync(cache, { encoding: 'utf8', recursive: true }) : [];
        assert.ok(files.some(file => file.endsWith('.bin')), 'Missing warm scanner cache in ' + root);
      }
      continue;
    }
    for (const [index, { cpu, elapsed, rss }] of [a, b].entries()) {
      console.log(i, order[index] === live ? 'live' : 'default', cpu.toFixed(2), elapsed, rss.toFixed(2));
    }
  }
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
