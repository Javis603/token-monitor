// @ts-check
'use strict';

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');

const KiB = 1024;
const MiB = 1024 * KiB;
const presets = {
  smoke:  { sessions: 6,    todaySessions: 2,   activeBytes: 4 * KiB,   ticks: 3 },
  small:  { sessions: 50,   todaySessions: 5,   activeBytes: 100 * KiB, ticks: 10 },
  medium: { sessions: 500,  todaySessions: 50,  activeBytes: 100 * KiB, ticks: 10 },
  large:  { sessions: 2000, todaySessions: 200, activeBytes: 200 * MiB, ticks: 10 }
};
const seed = 0x5eed;
const today = '2026-10-15';
const windows = [`today:${today}:${today}`, `month:2026-10-01:${today}`, 'allTime::'];

const help = `Usage: node scripts/engine/bench.js [options]
  --preset smoke|small|medium|large   Workload (default small)
  --active-mib N   Override initial active rollout size in MiB
  --ticks N        Override number of warm append scans
  --engine PATH    Engine A (default TM_ENGINE_BIN or prepared engine)
  --compare PATH   Alternate execution order with engine B
  --json           Print the full JSON report
  --out FILE       Write the full JSON report to FILE
  --help           Show usage

Offline only. Never builds or downloads an engine. Each scan must match the
synthetic Codex token buckets and message count exactly.`;

function zero() {
  return { input: 0, cachedInput: 0, output: 0, reasoning: 0, messages: 0 };
}

/** @typedef {ReturnType<typeof zero>} Counts */
/** @param {Counts} totals @param {Counts} delta */
function add(totals, delta) {
  totals.input += delta.input;
  totals.cachedInput += delta.cachedInput;
  totals.output += delta.output;
  totals.reasoning += delta.reasoning;
  totals.messages += delta.messages;
}

// Start with disjoint buckets. Only the rollout encoding combines the subsets.
/** @param {Counts} counts */
function usage(counts) {
  const input = counts.input + counts.cachedInput;
  const output = counts.output + counts.reasoning;
  return {
    input_tokens: input, cached_input_tokens: counts.cachedInput,
    output_tokens: output, reasoning_output_tokens: counts.reasoning, total_tokens: input + output
  };
}

/** @param {string[]} homes @param {number} index @param {string} day
 * @param {number} bytes @param {() => number} draw */
function rollout(homes, index, day, bytes, draw) {
  const id = '019a0000-0000-7000-8000-' + String(index).padStart(12, '0');
  const files = homes.map(home => {
    const dir = path.join(home, '.codex', 'sessions', ...day.split('-'));
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, `rollout-${day}T00-00-00-${id}.jsonl`);
  });
  const total = zero();
  /** @param {string} type @param {object} payload */
  function row(type, payload) {
    const timestamp = new Date(Date.parse(day) + total.messages * 10).toISOString();
    return JSON.stringify({ timestamp, type, payload }) + '\n';
  }
  const cwd = '/bench/repo';
  const header = row('session_meta', { id, source: 'cli', model_provider: 'openai', cwd })
    + row('turn_context', { model: 'gpt-5.2', cwd });
  for (const file of files) fs.writeFileSync(file, header);

  /** @param {number} bytes */
  function turn(bytes) {
    const delta = { input: draw(), cachedInput: draw(), output: draw(), reasoning: draw(), messages: 1 };
    add(total, delta);
    const call_id = 'call_' + total.messages;
    const call = row('response_item', { type: 'function_call', name: 'shell', arguments: '{}', call_id });
    const event = row('event_msg', {
      type: 'token_count', info: { last_token_usage: usage(delta), total_token_usage: usage(total) }
    });
    // ASCII only. Fill the target size with bounded tool responses, not one giant line.
    /** @param {string} output */
    const tool = output => row('response_item', { type: 'function_call_output', call_id, output });
    const padding = 'x'.repeat(bytes - call.length - event.length - tool('').length);
    const text = call + tool(padding) + event;
    for (const file of files) fs.appendFileSync(file, text);
    return delta;
  }

  let remaining = bytes - header.length;
  while (remaining > 0) {
    const size = remaining < 18 * KiB ? remaining : 16 * KiB;
    turn(size);
    remaining -= size;
  }
  return { total, turn };
}

/** @param {string[]} homes @param {typeof presets.small} workload */
function generate(homes, { sessions, todaySessions, activeBytes }) {
  let state = seed;
  function draw() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return 1 + (state >>> 24);
  }

  const cold = { today: zero(), month: zero(), allTime: zero() };
  // Keep only one turn in memory, even at 200 MiB.
  const active = rollout(homes, 0, today, activeBytes, draw);
  for (let index = 0; index < sessions; index++) {
    const day = index < todaySessions ? today : index % 2 ? '2026-10-03' : '2026-09-29';
    const { total } = index === 0 ? active : rollout(homes, index, day, 2 * KiB, draw);
    add(cold.allTime, total);
    if (day.startsWith('2026-10')) add(cold.month, total);
    if (day === today) add(cold.today, total);
  }
  const warm = { ...cold.today };
  function append() {
    add(warm, active.turn(2 * KiB));
    return { ...warm };
  }
  return { cold, append };
}

/** @param {number[]} values */
function stats(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const n = sorted.length;
  if (!n) throw new Error('Expected at least one sample');
  return {
    min: sorted[0], p50: sorted[Math.ceil(n * 0.5) - 1], p95: sorted[Math.ceil(n * 0.95) - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / n, max: sorted[n - 1]
  };
}

/** @param {number} a @param {number} b */
function compare(a, b) {
  const speedup = a / b;
  return { a, b, speedup, speedupPercent: (speedup - 1) * 100 };
}

/** @param {string} label @param {any} report @param {Counts} expected */
function checkParity(label, report, expected) {
  const actual = zero();
  if (!Array.isArray(report?.entries)) throw new Error(`${label}: missing entries`);
  for (const row of report.entries) {
    const counts = {
      input: row.input, cachedInput: row.cacheRead, output: row.output,
      reasoning: row.reasoning, messages: row.messageCount
    };
    for (const [key, value] of Object.entries(counts)) {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label}: invalid ${key}: ${value}`);
    }
    add(actual, counts);
  }
  const totals = {
    input: report.totalInput, cachedInput: report.totalCacheRead, output: report.totalOutput,
    messages: report.totalMessages
  };
  // Reasoning is available only on entries.
  for (const [source, counts] of Object.entries({ entries: actual, totals })) {
    for (const [key, found] of Object.entries(counts)) {
      const value = expected[/** @type {keyof Counts} */ (key)];
      if (found !== value) throw new Error(`${label}: parity mismatch in ${source}.${key}: expected ${value}, got ${found}`);
    }
  }
}

/** @param {string} home */
function environment(home) {
  return {
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'), TOKSCALE_CONFIG_DIR: path.join(home, '.tokscale'),
    TMPDIR: home, TMP: home, TEMP: home, TZ: 'UTC', NO_COLOR: '1',
    TOKSCALE_PRICING_CACHE_ONLY: '1', TOKSCALE_CURSOR_SKIP_DESKTOP_IMPORT: '1',
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot
  };
}

/** @typedef {{path: string, home: string, signal: AbortSignal}} Command */
/** @param {Command} command @param {string[]} args */
function invoke({ path: file, home, signal }, args) {
  signal.throwIfAborted();
  const start = performance.now();
  const child = spawn(file, args, {
    cwd: home, env: environment(home), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    signal, killSignal: 'SIGKILL'
  });
  /** @type {Buffer[]} */
  const chunks = [];
  let firstByte = 0;
  let end = 0;
  let stderr = '';
  let peak = 0;
  const timer = process.platform === 'linux' && child.pid ? setInterval(() => {
    try {
      const status = fs.readFileSync(`/proc/${child.pid}/status`, 'utf8');
      const rss = /^VmHWM:\s+(\d+)/m.exec(status);
      if (rss) peak = Math.max(peak, Number(rss[1]) * KiB);
    } catch { /* Process exited or procfs unavailable. */ }
  }, 5) : undefined;
  child.stdout.on('data', chunk => {
    firstByte ||= performance.now();
    chunks.push(chunk);
  });
  child.stdout.on('end', () => { end = performance.now(); });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  return new Promise((resolve, reject) => {
    /** @type {Error | undefined} */
    let error;
    child.on('error', cause => { error = cause; });
    // Wait for closed pipes even on interruption, before removing the home.
    child.on('close', (code, killed) => {
      clearInterval(timer);
      if (error || code !== 0) return reject(error || new Error(`${file} exited ${killed || code}: ${stderr.trim()}`));
      const bytes = Buffer.concat(chunks);
      resolve({ start, stdout: bytes.toString('utf8'), bytes: bytes.length, stdoutMs: end - firstByte, childPeakRssBytes: peak || null });
    });
  });
}

/** @param {Command} command @param {boolean} cold */
async function scan(command, cold) {
  const range = cold ? windows.flatMap(w => ['--window', w]) : ['--since', today, '--until', today];
  const { start, stdout, ...sample } = await invoke(command, [
    '--offline', '--json', '--no-spinner', '--client', 'codex', '--home', command.home,
    '--bucket-timezone', 'UTC', '--group-by', 'client,workspace,session,model', ...range
  ]);
  const parseStart = performance.now();
  const report = JSON.parse(stdout);
  const end = performance.now();
  return { report, timing: { ...sample, parseMs: end - parseStart, wallMs: end - start } };
}

/** @param {string | undefined} override @param {string} home @param {AbortSignal} signal */
async function prepare(override, home, signal) {
  const binary = require('./ensure').resolvePrepared({ override });
  if (binary.source === 'missing') throw new Error('No prepared engine. Supply --engine PATH or TM_ENGINE_BIN.');
  fs.mkdirSync(home);
  const command = { path: binary.path, home, signal };
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(binary.path, { signal })) hash.update(chunk);
  const version = (await invoke(command, ['--version'])).stdout.trim();
  const engine = { path: binary.path, version, sha256: hash.digest('hex'), engineHash: binary.hash };
  return { command, engine };
}

/** @param {string[]} args */
function options(args) {
  const { values } = parseArgs({ args, options: {
    preset: { type: 'string', default: 'small' }, ticks: { type: 'string' }, 'active-mib': { type: 'string' },
    engine: { type: 'string' }, compare: { type: 'string' }, json: { type: 'boolean' },
    out: { type: 'string' }, help: { type: 'boolean' }
  } });
  if (!Object.hasOwn(presets, values.preset)) throw new Error('Unknown preset: ' + values.preset);
  const preset = /** @type {keyof typeof presets} */ (values.preset);
  const workload = { preset, seed, today, ...presets[preset] };
  if (values.ticks !== undefined) workload.ticks = Number(values.ticks);
  if (!Number.isSafeInteger(workload.ticks) || workload.ticks < 1) throw new Error('--ticks must be a positive integer');
  if (values['active-mib'] !== undefined) {
    workload.activeBytes = Math.round(Number(values['active-mib']) * MiB);
    if (!Number.isSafeInteger(workload.activeBytes) || workload.activeBytes < 2 * KiB) {
      throw new Error('--active-mib must specify at least 2 KiB');
    }
  }
  return { ...values, workload };
}

/** @param {ReturnType<typeof options>} config @param {string} root @param {AbortSignal} signal */
async function benchmark({ engine, compare: other, workload }, root, signal) {
  const candidates = [await prepare(engine, path.join(root, 'A'), signal)];
  if (other !== undefined) candidates.push(await prepare(other, path.join(root, 'B'), signal));
  const data = generate(candidates.map(c => c.command.home), workload);
  const results = [];
  for (const { command, engine } of candidates) {
    const { report, timing } = await scan(command, true);
    if (report?.schemaVersion !== 1) throw new Error('Unsupported window schema');
    for (const [name, expected] of Object.entries(data.cold)) {
      checkParity(`${engine.path} cold ${name}`, report.windows?.[name], expected);
    }
    /** @type {(typeof timing)[]} */
    const ticks = [];
    results.push({ engine, cold: timing, ticks });
  }

  const expectedTicks = [];
  for (let tick = 1; tick <= workload.ticks; tick++) {
    const expected = data.append();
    expectedTicks.push(expected);
    for (let i = 0; i < candidates.length; i++) {
      const index = (tick + i) % candidates.length;
      const { command, engine } = candidates[index];
      const { report, timing } = await scan(command, false);
      checkParity(`${engine.path} tick ${tick}`, report, expected);
      results[index].ticks.push(timing);
    }
  }
  const runs = results.map(result => ({
    ...result, warmMs: stats(result.ticks.map(t => t.wallMs)),
    warmStdoutMs: stats(result.ticks.map(t => t.stdoutMs)), warmParseMs: stats(result.ticks.map(t => t.parseMs))
  }));
  const [a, b] = runs;
  const comparison = b && {
    cold: compare(a.cold.wallMs, b.cold.wallMs),
    warmP50: compare(a.warmMs.p50, b.warmMs.p50), warmP95: compare(a.warmMs.p95, b.warmMs.p95),
    warmMean: compare(a.warmMs.mean, b.warmMs.mean)
  };
  const cpus = os.cpus();
  const machine = {
    os: os.platform(), release: os.release(), arch: os.arch(), cpu: cpus[0]?.model, cores: cpus.length,
    ramBytes: os.totalmem(), node: process.version
  };
  return {
    schemaVersion: 1, machine, workload, expected: { cold: data.cold, ticks: expectedTicks },
    runs, comparison, parentPeakRssBytes: process.resourceUsage().maxRSS * KiB
  };
}

/** @param {Awaited<ReturnType<typeof benchmark>>} report */
function print(report) {
  const { machine, workload, runs, comparison } = report;
  console.log(`${machine.os} ${machine.arch}, ${machine.cpu} (${machine.cores} cores), Node ${machine.node}`);
  console.log(`${workload.preset}: ${workload.sessions} sessions, ${workload.ticks} append ticks, exact parity passed`);
  /** @param {ReturnType<typeof stats>} values */
  const rounded = values => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.toFixed(3)]));
  for (const [i, { engine, cold, warmMs, warmStdoutMs, warmParseMs }] of runs.entries()) {
    console.log(`${i ? 'B' : 'A'}: ${engine.path} (${engine.version})`);
    console.log(`Cold: ${cold.wallMs.toFixed(2)} ms, JSON parse ${cold.parseMs.toFixed(2)} ms`);
    console.table({
      'Warm wall (ms)': rounded(warmMs), 'Warm stdout (ms)': rounded(warmStdoutMs), 'Warm parse (ms)': rounded(warmParseMs)
    });
  }
  if (comparison) {
    console.log('B relative to A');
    console.table(Object.entries(comparison).map(([metric, row]) => ({
      metric, 'A (ms)': row.a.toFixed(2), 'B (ms)': row.b.toFixed(2),
      speedup: row.speedup.toFixed(2) + 'x', 'speedup (%)': row.speedupPercent.toFixed(2)
    })));
  }
}

async function main() {
  const config = options(process.argv.slice(2));
  if (config.help) return console.log(help);
  const controller = new AbortController();
  function interrupt() {
    process.exitCode = 130;
    controller.abort();
  }
  process.on('SIGINT', interrupt);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-engine-bench-'));
  try {
    const report = await benchmark(config, root, controller.signal);
    const json = JSON.stringify(report, null, 2);
    if (config.out) fs.writeFileSync(config.out, json + '\n');
    if (config.json) console.log(json);
    else print(report);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    process.off('SIGINT', interrupt);
  }
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode ||= 1;
});

module.exports = { generate, options, checkParity, stats, compare };
