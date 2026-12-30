// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const recap = '../../src/electron/renderer/dashboard/recap';
const { MESSAGES, translate } = require('../../src/electron/renderer/i18n');
const { addDays, buildRecapSnapshot } = require(`${recap}/model`);
const { BEATS, KIND, NONE, beatsOf, dealParticles, particleUnit } = require(`${recap}/formations`);
const { cameraMatrix, createFlatEngine, outline, project, runOn } = require(`${recap}/engine`);
const { RUSH_SPEED, SWING_SECONDS, createStage, drawStill, drift, facing, mixCamera, rushSpeed, swing, turn, turnOut } = require(`${recap}/stage`);
const { CHAPTER_NAMES, createFormat, tell, yearSoFar } = require(`${recap}/story`);
const { SIZES, cardLayout, drawBrand, placeArt, shareColumns } = require(`${recap}/card`);
const { legible, outgrown, sameField, weigh } = require(`${recap}/view`);

const TODAY = '2026-12-06';
const MIXES = { codex: 0.71, claude: 0.24, cursor: 0.0499, amp: 0.0001 };

/** A year with every chapter in it. @param {number} [days] */
function richYear(days = 180) {
  const daily = Array.from({ length: days }, (_, i) => {
    const date = addDays('2026-05-20', i);
    const tokens = Math.round(40_000_000 * (1 + Math.sin(i * 1.7)) + 3_000_000 + (i === 100 ? 900_000_000 : 0));
    const models = i < 60 ? { 'gpt-5': 0.8, 'opus-4': 0.2 } : i < 120 ? { 'gpt-6': 0.6, 'opus-4': 0.4 } : { 'opus-5': 0.7, 'gpt-6': 0.3 };
    // Prices fall through the year, so the dearest day need not be the busiest.
    const price = i < 60 ? 2.5e-6 : i < 120 ? 0.8e-6 : 0.5e-6;
    const split = (/** @type {Record<string, number>} */ mix) => Object.fromEntries(Object.entries(mix).map(([id, share]) => [id, { tokens: tokens * share, cost: tokens * share * price }]));
    return {
      date, tokens, cost: tokens * price, activeTimeMs: 5_000_000, perClient: split(MIXES), perModel: split(/** @type {any} */ (models)),
      cacheReadTokens: tokens * 0.93, cacheWriteTokens: tokens * 0.03, outputTokens: tokens * 0.004
    };
  });
  const sessions = Array.from({ length: 400 }, (_, i) => ({
    title: `Session ${i}`, totalTokens: 1000 + i, costUsd: 0.4, client: 'codex', projectLabel: ['app', 'site', 'api', 'docs'][i % 7 % 4], subagentCount: i % 3,
    startedAt: new Date(`${addDays('2026-05-20', i % days)}T${String((9 + (i % 11)) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`).toISOString()
  }));
  return buildRecapSnapshot({ daily, summary: { activeDaysComplete: true, timeMetrics: { maxConcurrentSessions: 12, longestContinuousMs: 9e6 } } }, {
    todayKey: TODAY, sessions, values: { 2026: { multiple: 32.2, paidUsd: 744, usageUsd: 23_950 } }, clientLabel: (/** @type {string} */ id) => id.toUpperCase()
  });
}
const snap = richYear();
const field = dealParticles(snap);
/** A 2D canvas that takes everything and shows nothing. @type {any} */
const pen = new Proxy({}, {
  get: (_target, name) => (name === 'createImageData' ? (/** @type {number} */ width, /** @type {number} */ height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) : () => {}),
  set: () => true
});
/** A canvas on a machine without WebGL. @returns {any} */
function plainCanvas() {
  /** @type {any} */
  const canvas = {
    width: 0, height: 0, on: {}, addEventListener: (/** @type {string} */ name, /** @type {any} */ run) => { canvas.on[name] = run; },
    getContext: (/** @type {string} */ kind) => (kind === '2d' ? pen : null), cloneNode: () => canvas, replaceWith() {}
  };
  return canvas;
}
/** Frames on request. @param {any} context @returns {(frames: number) => void} */
function handCrank(context) {
  /** @type {Array<(now: number) => void>} */
  const queue = [];
  const real = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (/** @type {any} */ run) => queue.push(run);
  context.after(() => { globalThis.requestAnimationFrame = real; });
  let now = 0;
  return (frames) => { for (let i = 0; i < frames; i += 1) { now += 40; queue.shift()?.(now); } };
}
const glyph = new Float32Array([-1, -0.4, 1, 0.4, 0, 0]);
const palette = { ink: [0.9, 0.9, 0.9], accent: [0.4, 0.7, 1], tools: field.toolIds.map(() => [0.2, 0.6, 0.6]) };
/** @param {number} width @param {number} height @param {boolean} [revealed] @param {any} [of] */
const env = (width, height, revealed = true, of = snap) => ({ snap: of, palette, glyph, width, height, gutter: 190, aspect: width / height, revealed, still: false });

test('the next picture follows reveals, skipped chapters, short years and reduced motion', () => {
  const { nextBeat } = require(`${recap}/view`);
  const story = { chapterIds: ['open', 'year', 'clock', 'output', 'finale'], activeDays: 7 };
  const seen = new Set();
  assert.deepEqual(nextBeat(story, 1, 0, seen, false), { id: 'year', beat: 1, revealed: false });
  assert.deepEqual(nextBeat({ ...story, activeDays: 1 }, 1, 0, seen, false), { id: 'clock', beat: 0, revealed: false });
  assert.deepEqual(nextBeat(story, 2, 0, seen, false), { id: 'clock', beat: 0, revealed: true });
  assert.deepEqual(nextBeat(story, 3, 0, seen, false), { id: 'output', beat: 0, revealed: true });
  seen.add('clock').add('output');
  assert.deepEqual(nextBeat(story, 2, 0, seen, false), { id: 'output', beat: 0, revealed: false });
  assert.deepEqual(nextBeat(story, 2, 0, seen, true), { id: 'output', beat: 0, revealed: true });
  assert.deepEqual(nextBeat(story, 3, 0, seen, true), { id: 'finale', beat: 2, revealed: false });
  assert.equal(nextBeat(story, 4, 2, seen, false), null);
});

test('worker layouts transfer without functions and reproduce the same pictures and motion', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const path = require('node:path');
  /** @type {any} */
  let reply;
  /** @type {any} */
  const scope = {
    importScripts(/** @type {string[]} */ ...files) { for (const file of files) load(file); },
    postMessage(/** @type {any} */ data, /** @type {ArrayBuffer[]} */ transfer) {
      assert.ok(transfer.includes(data.layout.pos.buffer));
      reply = structuredClone(data, { transfer });
      assert.equal(data.layout.pos.byteLength, 0);
    }
  };
  const context = vm.createContext({ self: scope });
  /** @param {string} file */
  function load(file) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, recap, file), 'utf8'), context, { filename: file });
  }
  load('formationWorker.js');
  scope.onmessage({ data: { snap: structuredClone(snap) } });
  scope.onmessage({ data: { ticket: 1, id: 'open', beat: 0, options: { glyph, palette } } });
  assert.deepEqual(reply.field, field);
  const opening = BEATS.open[0];
  // A resize during startup changes the camera, not the particle positions.
  for (const [w, h] of [[1200, 780], [720, 900]]) {
    const direct = opening(field, env(w, h));
    const ready = opening.animate({ ...reply.layout, aspect: w / h });
    for (const key of ['pos', 'col', 'delay', 'origin', 'originCol']) assert.deepEqual(ready[key], direct[key], key);
    assert.deepEqual(ready.camera(1), direct.camera(1));
  }
  scope.onmessage({ data: { ticket: 2, id: 'year', beat: 0, options: env(1200, 780) } });
  assert.deepEqual(reply.layout.pos, BEATS.year[0](field, env(1200, 780)).pos);
  const small = dealParticles(snap, 3000);
  scope.onmessage({ data: structuredClone({ field: small, snap }) });
  for (const id of snap.chapterIds.slice(1)) {
    for (const [beat, make] of beatsOf(id, snap).entries()) {
      const options = env(1200, 780);
      const direct = make(small, options);
      scope.onmessage({ data: { ticket: 7, id, beat, options } });
      assert.equal(reply.ticket, 7);
      const ready = make.animate(reply.layout);
      for (const key of ['pos', 'col', 'delay', 'lines', 'anchors', 'ticks', 'seconds']) assert.deepEqual(ready[key], direct[key], id + ' ' + key);
      for (const t of [0, 1.8, 4]) {
        assert.deepEqual(ready.camera(t, 0.4), direct.camera(t, 0.4));
        assert.equal(ready.flow?.pace(t), direct.flow?.pace(t));
        assert.equal(ready.progress?.(t, ready.seconds), direct.progress?.(t, direct.seconds));
        assert.equal(ready.tally?.(t), direct.tally?.(t));
        assert.equal(ready.flare?.(t), direct.flare?.(t));
      }
    }
  }
});

test('preparation keeps only the requested beat and falls back on misses or worker failure', () => {
  const vm = require('node:vm');
  /** @type {any} */
  let worker;
  /** @type {any} */
  let idle;
  /** @type {any} */
  let expire;
  /** @type {any} */
  const window = { TokenMonitorRecapFormations: require(`${recap}/formations`) };
  const context = vm.createContext({
    window,
    Worker: class {
      constructor() { worker = this; }
      terminate() { Object.assign(this, { terminated: true }); }
      postMessage(/** @type {any} */ message) { worker.message = message; }
    },
    requestIdleCallback: (/** @type {any} */ fn) => { idle = fn; return 1; },
    cancelIdleCallback: () => { idle = null; },
    setTimeout: (/** @type {any} */ fn) => { expire = fn; }
  });
  vm.runInContext(require('node:fs').readFileSync(require.resolve(`${recap}/view`), 'utf8'), context);
  const preloaded = /** @type {any[]} */ ([]);
  const ahead = window.TokenMonitorRecapView.createLookahead((/** @type {any} */ data) => preloaded.push(data));
  window.TokenMonitorRecapView.prime();
  assert.equal(worker.message, undefined, 'a press alone sends no usage');
  expire();
  assert.equal(worker.terminated, true, 'a cancelled press releases its worker');
  window.TokenMonitorRecapView.prime();
  const first = worker;
  window.TokenMonitorRecapView.prime();
  ahead.deal(snap);
  expire();
  assert.equal(worker, first);
  assert.ok(!first.terminated, 'expiry cannot stop the active worker');
  assert.equal(first.message.snap, snap);
  ahead.open({ glyph, palette }, () => assert.fail('the old visit was cancelled'));
  const cancelled = first.message.ticket;
  ahead.clear();
  ahead.deal(snap);
  let started = 0;
  ahead.open({ glyph, palette }, (/** @type {any} */ next) => { started++; assert.equal(next, field); });
  first.onmessage({ data: { ticket: cancelled, layout: {} } });
  first.onerror();
  assert.ok(ahead.opening);
  worker.onmessage({ data: { ticket: worker.message.ticket, layout: {}, field } });
  assert.equal(started, 1);
  assert.ok(!ahead.opening);
  const opts = env(1200, 780);
  const make = BEATS.output[0];
  ahead.prepare(field, snap, { id: 'output', beat: 0 }, () => opts);
  idle();
  const late = worker.message.ticket;
  ahead.prepare(field, snap, { id: 'output', beat: 0 }, () => opts);
  idle();
  worker.onmessage({ data: { ticket: late, layout: {} } });
  assert.ok(!ahead.take(field, make, opts));
  const layout = {};
  worker.onmessage({ data: { ticket: worker.message.ticket, layout } });
  assert.deepEqual(preloaded, []);
  idle();
  assert.deepEqual(preloaded, [layout]);
  assert.equal(ahead.take(field, make, opts), layout);
  for (const change of [{ width: 780 }, { palette: {} }, { revealed: false }, { gutter: 200 }]) {
    assert.ok(!ahead.take(field, make, { ...opts, ...change }));
  }
  assert.ok(!ahead.take({}, make, opts));
  assert.ok(!ahead.take(field, BEATS.projects[0], opts));
  ahead.prepare(field, snap, { id: 'output', beat: 0 }, () => opts);
  worker.onerror();
  assert.equal(idle, null);
  assert.equal(worker.terminated, true);
  assert.ok(!ahead.take(field, make, opts));
  const broken = window.TokenMonitorRecapView.createLookahead();
  broken.deal(snap);
  let fallback = 0;
  broken.open({ glyph, palette }, () => fallback++);
  worker.onerror();
  worker.onerror();
  assert.equal(fallback, 1);
  assert.ok(!broken.opening);
});

function gpuFixture() {
  const { createGpuEngine } = require(`${recap}/engine`);
  const writes = /** @type {any[]} */ ([]);
  const bindings = /** @type {any[]} */ ([]);
  const draws = /** @type {any[]} */ ([]);
  const cameras = new Map();
  let program = /** @type {unknown} */ (null);
  const gl = new Proxy(/** @type {any} */ ({
    LINK_STATUS: 0x8B82, ACTIVE_UNIFORMS: 0x8B86, POINTS: 0,
    getExtension: () => ({}), createProgram: () => ({}),
    useProgram: (/** @type {unknown} */ p) => { program = p; },
    getProgramParameter(/** @type {unknown} */ _p, /** @type {number} */ key) {
      return key === this.ACTIVE_UNIFORMS ? 1 : key === this.LINK_STATUS;
    },
    getActiveUniform: () => ({ name: 'uCam' }),
    getUniformLocation: (/** @type {unknown} */ p, /** @type {string} */ name) => ({ program: p, name }),
    uniformMatrix4fv(/** @type {any} */ location, /** @type {boolean} */ transpose, /** @type {Float32Array} */ matrix) {
      cameras.set(program, { location, transpose, matrix });
    },
    drawArrays(/** @type {number} */ mode, /** @type {number} */ first, /** @type {number} */ count) {
      draws.push({ mode, first, count, program, camera: cameras.get(program) });
    },
    NO_ERROR: 0, getError: () => 0,
    createBuffer: () => ({}), createVertexArray: () => ({}),
    bindVertexArray: (/** @type {unknown} */ vao) => { if (vao) bindings.push(vao); },
    bufferSubData: (/** @type {unknown[]} */ ...args) => writes.push(args[2])
  }), { get: (target, key) => target[key] ?? (() => {}) });
  const engine = createGpuEngine(/** @type {any} */ ({ getContext: () => gl }));
  const shape = () => ({ pos: new Float32Array(4), col: new Float32Array(4), delay: new Float32Array(1) });
  return { engine, gl, writes, bindings, draws, shape };
}

test('the GPU draws the full particle field with the camera uniform from its own program', () => {
  const { engine, gl, draws } = gpuFixture();
  const opening = BEATS.open[0](field, env(320, 200));
  drawStill(engine, field, opening, { width: 320, height: 200, light: false, ink: palette.ink });

  const points = draws.find((draw) => draw.mode === gl.POINTS);
  assert.ok(points, 'the particle pass must draw points');
  assert.deepEqual([points.first, points.count], [0, field.n]);
  assert.equal(points.camera?.location?.name, 'uCam');
  assert.equal(points.camera.location.program, points.program);
  assert.equal(points.camera.transpose, false);
  assert.deepEqual(points.camera.matrix, cameraMatrix(opening.camera(0), 320 / 200));
});

test('preloaded GPU destinations switch only on a match, after capturing the outgoing picture', () => {
  const { engine, gl, writes, bindings, draws, shape } = gpuFixture();
  let checks = 0;
  gl.getError = () => { checks++; return gl.NO_ERROR; };
  const a = shape(), b = shape(), c = shape();
  engine.deal({ n: 1, seed: new Float32Array(4) });
  engine.aim(a, null);
  const first = bindings[0];
  engine.preload(b);
  writes.length = 0;
  engine.aim({ ...b }, {});
  assert.equal(bindings.at(-1), first);
  assert.equal(draws.filter((draw) => draw.mode === gl.POINTS).length, 1, 'capture the outgoing particles');
  assert.equal(writes.length, 0, 'prepared targets need no upload on the transition frame');
  engine.preload(a);
  writes.length = 0;
  engine.aim(c, {});
  assert.equal(bindings.at(-1), bindings[3]);
  assert.equal(writes.length, 3);
  assert.equal(writes[0], c.pos, 'a skipped prediction uses the requested picture');
  assert.equal(checks, 2, 'one error check per idle upload, none on the transition');
});

for (const failure of ['createBuffer', 'createVertexArray', 'bufferData', 'bufferSubData']) {
  test(`a failed spare ${failure} keeps the working GPU destination`, () => {
    const { engine, gl, shape, writes } = gpuFixture();
    const particles = { n: 1, seed: new Float32Array(4) };
    const bound = /** @type {any[]} */ ([]);
    const deleted = new Set();
    gl.bindBuffer = (/** @type {number} */ _target, /** @type {any} */ b) => { if (b) bound.push(b); };
    gl.deleteBuffer = gl.deleteVertexArray = (/** @type {any} */ b) => { if (b) deleted.add(b); };
    engine.deal(particles);
    engine.aim(shape(), null);
    const active = bound.slice(-3);
    const next = shape();
    const original = gl[failure];
    let error = 0;
    gl.getError = () => { const code = error; error = 0; return code; };
    gl[failure] = () => {
      gl[failure] = original;
      if (failure.startsWith('create')) return null;
      error = failure === 'bufferData' ? 0x0505 : 0x0501;
    };
    engine.preload(next);
    writes.length = 0;
    engine.aim(next, {});
    assert.deepEqual(writes, [next.pos, next.col, next.delay]);
    assert.ok(active.every((b, i) => bound.at(i - 3) === b && !deleted.has(b)));
    assert.ok(deleted.size > 0, 'release partial staging resources');
    engine.preload(shape());
    assert.equal(writes.length, 3, 'do not retry a failed spare on every transition');

    engine.deal(particles);
    engine.aim(shape(), null);
    engine.preload(next);
    writes.length = 0;
    engine.aim(next, {});
    assert.equal(writes.length, 0, 'a new field can preload again');
  });
}

test('a failed replacement upload invalidates the earlier prediction', () => {
  const { engine, gl, shape, writes } = gpuFixture();
  engine.deal({ n: 1, seed: new Float32Array(4) });
  engine.aim(shape(), null);
  const next = shape();
  engine.preload(next);
  gl.getError = () => 0x0501;
  engine.preload(shape());
  writes.length = 0;
  engine.aim(next, {});
  assert.deepEqual(writes, [next.pos, next.col, next.delay]);
});

test('one particle is a round number of tokens and the field fits its budget', () => {
  assert.equal(particleUnit(78.9e9, 90_000), 1_000_000);
  assert.equal(particleUnit(100e9, 90_000), 2_000_000);
  assert.equal(particleUnit(300_000, 90_000), 5);
  assert.equal(particleUnit(12, 90_000), 1);
  for (const total of [1, 999, 90_000, 90_001, 4.6e6, 7.7e12]) assert.ok(total / particleUnit(total, 90_000) <= 90_000);
});

test('particles carry the year\'s own proportions', () => {
  assert.ok(Math.abs(field.n - snap.totalTokens / field.unit) <= 1);
  assert.equal(field.counts.reduce((/** @type {number} */ s, /** @type {number} */ v) => s + v, 0), field.n);
  snap.days.forEach((/** @type {any} */ day, /** @type {number} */ d) => assert.ok(Math.abs(field.counts[d] - day.tokens / field.unit) <= 1, day.date));
  /** @param {Uint8Array} slots @param {number} slot */
  const held = (slots, slot) => slots.reduce((s, v) => s + (v === slot ? 1 : 0), 0) / field.n;
  // Remainders carry over, so even a tool with a ten-thousandth of the year is there.
  snap.tools.forEach((/** @type {any} */ tool, /** @type {number} */ i) => assert.ok(Math.abs(held(field.tool, i) - tool.pct / 100) < 2 / field.n, tool.id));
  assert.ok(held(field.tool, 3) > 0);
  assert.equal(held(field.tool, NONE), 0);
  assert.ok(Math.abs(held(field.kind, KIND.output) - 0.004) < 2 / field.n);
  assert.ok(Math.abs(held(field.kind, KIND.read) - 0.93) < 2 / field.n);
  // The same year always deals the same field.
  assert.deepEqual(dealParticles(snap), field);
});

test('usage nobody can be named for keeps its own particles', () => {
  const tokens = 1_000_000;
  const mix = { codex: { tokens: tokens * 0.09 }, claude: { tokens: tokens * 0.01 }, unknown: { tokens: tokens * 0.9 } };
  const dealt = dealParticles(buildRecapSnapshot({ daily: Array.from({ length: 20 }, (_, i) => ({ date: addDays('2026-06-01', i), tokens, perClient: mix, perModel: { 'gpt-6': { tokens: tokens * 0.4 } } })) }, { todayKey: TODAY }));
  const held = (/** @type {Uint8Array} */ slots, /** @type {number} */ slot) => slots.reduce((s, v) => s + (v === slot ? 1 : 0), 0) / dealt.n;
  assert.ok(Math.abs(held(dealt.tool, NONE) - 0.9) < 2 / dealt.n);
  assert.ok(Math.abs(held(dealt.tool, 0) - 0.09) < 2 / dealt.n);
  assert.ok(Math.abs(held(dealt.model, NONE) - 0.6) < 2 / dealt.n);
});

test('every formation places every particle and keeps the picture in frame', () => {
  for (const [width, height] of [[1280, 820], [760, 560], [620, 780], [2200, 900]]) {
    for (const id of snap.chapterIds) {
      for (const revealed of [false, true]) {
        beatsOf(id, snap).forEach((/** @type {any} */ make, /** @type {number} */ beat) => {
          const name = `${id}#${beat} ${revealed} at ${width}x${height}`;
          const shape = make(field, env(width, height, revealed));
          assert.equal(shape.pos.length, field.n * 4, name);
          for (const list of [shape.pos, shape.col, shape.delay, shape.lines || []]) assert.ok(list.every(Number.isFinite), name);
          assert.ok(shape.delay.every((/** @type {number} */ v) => v >= 0 && v <= 1.8), `${name} leaves in time`);
          if (id === 'year' && beat === 0) return;
          for (const t of [0, 4, 26]) {
            const matrix = cameraMatrix(shape.camera(t), width / height);
            for (const anchor of shape.anchors) {
              const p = project(matrix, anchor.at, width, height);
              assert.ok(p.depth > 0 && p.x > -2 && p.x < width + 2 && p.y > 44 && p.y < height - 52, `${name} ${anchor.id} at ${t}s: ${Math.round(p.x)},${Math.round(p.y)}`);
            }
            for (const tick of shape.ticks || []) {
              const p = project(matrix, tick.at, width, height);
              assert.ok(p.x > 0 && p.x < width && p.y > 44 && p.y < height - 24, `${name} ${tick.month ?? tick.hour} at ${t}s: ${Math.round(p.x)},${Math.round(p.y)}`);
            }
          }
        });
      }
    }
  }
});

/** Histories unlike the one above: what else a user may bring. */
const OTHERS = (() => {
  /** @param {string} from @param {number} count @param {(i: number, date: string) => any} row */
  const days = (from, count, row) => Array.from({ length: count }, (_, i) => { const date = addDays(from, i); return { date, ...row(i, date) }; }).filter((d) => d.tokens > 0);
  /** @param {number} tokens @param {string} client @param {string} model @param {number} [price] */
  const flat = (tokens, client, model, price = 1e-6) => ({ tokens, cost: tokens * price, perClient: { [client]: { tokens, cost: tokens * price } }, perModel: { [model]: { tokens, cost: tokens * price, ...(price ? {} : { unpricedTokens: tokens }) } } });
  const many = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`tool-${i}`, { tokens: 1e9 / (i + 1), cost: 900 / (i + 1) }]));
  /** @type {Record<string, any[]>} */
  const daily = {
    'one day': days(TODAY, 1, () => flat(680_000, 'claude', 'opus')),
    'two days': days('2026-12-05', 2, () => flat(60_000, 'claude', 'opus')),
    'a first week': days('2026-11-28', 7, (i) => flat(60_000 * (1 + i), i % 2 ? 'claude' : 'codex', 'opus')),
    'two ends of a year': days('2026-01-05', 336, (i) => flat(i < 12 || i > 320 ? 4e7 : 0, 'claude', i < 100 ? 'opus-4' : 'opus-5')),
    'one enormous day': days('2026-10-20', 40, (i) => flat(i === 20 ? 9e9 : 1000 + i, 'codex', 'gpt')),
    'free models': days('2026-09-01', 60, (i) => flat(2e6 + i, 'ollama', 'qwen', 0)),
    'totals only': days('2026-08-01', 90, (i) => ({ tokens: 1e6 * (1 + (i % 9)) })),
    'a very heavy year': days('2026-01-01', 340, (i) => ({ ...flat(1e10 * (1 + (i % 5)), 'codex', `model-${i % 40}`), perClient: many }))
  };
  return Object.entries(daily).map(([name, rows]) => {
    const of = buildRecapSnapshot({ daily: rows }, { todayKey: TODAY, values: { 2026: name === 'one day' ? { multiple: 1.05, paidUsd: 20, usageUsd: 21 } : name === 'a very heavy year' ? { multiple: 4200, paidUsd: 5, usageUsd: 21_000 } : null } });
    return { name, of };
  });
})();

test('any amount of usage makes every picture its chapters ask for', () => {
  for (const { name, of } of OTHERS) {
    const dealt = dealParticles(of);
    const tools = dealt.toolIds.map(() => [0.2, 0.6, 0.6]);
    for (const [width, height] of [[1280, 820], [620, 780], [760, 560]]) {
      for (const id of of.chapterIds) {
        beatsOf(id, of).forEach((/** @type {any} */ make, /** @type {number} */ beat) => {
          const what = `${id}#${beat} with ${name} at ${width}x${height}`;
          const shape = make(dealt, { ...env(width, height, true, of), palette: { ...palette, tools } });
          for (const list of [shape.pos, shape.col, shape.delay, shape.lines || []]) assert.ok(list.every(Number.isFinite), what);
          assert.ok(shape.delay.every((/** @type {number} */ v) => v >= 0 && v <= 1.8), `${what} leaves in time`);
          if (id === 'year' && beat === 0) return;
          const matrix = cameraMatrix(shape.camera(4), width / height);
          assert.ok(matrix.every(Number.isFinite), `${what} camera`);
          for (const anchor of shape.anchors) {
            const p = project(matrix, anchor.at, width, height);
            assert.ok(p.depth > 0 && p.x > -2 && p.x < width + 2 && p.y > 40 && p.y < height - 44, `${what} ${anchor.id}: ${Math.round(p.x)},${Math.round(p.y)}`);
          }
        });
      }
    }
  }
});

test('any amount of usage has something true to say', () => {
  const t = (/** @type {string} */ key, /** @type {any} */ vars) => translate('en', key, vars || {});
  const fmt = createFormat({ locale: 'en', formatTokens: (/** @type {number} */ v) => `${Math.round(v)}`, formatDuration: String, formatMoney: (/** @type {number} */ v) => `$${v.toFixed(2)}`, clientLabel: String });
  for (const { name, of } of OTHERS) {
    const dealt = dealParticles(of);
    for (const id of of.chapterIds) {
      const told = tell(id, { t, fmt, snap: of, field: dealt, revealed: true, guess: null, names: { project: String, session: String, device: String } });
      const words = JSON.stringify(told);
      assert.doesNotMatch(words, /[{]\w+[}]|undefined|NaN|Infinity|dashboard\.recap|\$0\.00/, `${name} ${id}: ${words}`);
      assert.doesNotMatch(words, /\b1 (?:active days|tools|sessions|projects|times)\b/, `${name} ${id}: ${words}`);
      if (!of.cost) assert.ok(!words.includes('$'), `${name} ${id} speaks of money it does not know`);
      // The headline keeps to one figure; what it cost comes right under it.
      else if (id === 'year') {
        assert.equal(told.cost, `$${of.cost.total.toFixed(2)}`, name);
        assert.ok(told.headline.includes(fmt.tokens(of.totalTokens)) && !told.headline.includes('$'), `${name}: ${told.headline}`);
      }
    }
  }
});

test('a short history skips the beats it cannot fill', () => {
  const [one] = OTHERS;
  assert.equal(beatsOf('year', one.of).length, 1, 'no walk down a street of one tower');
  assert.equal(beatsOf('year', snap).length, 2);
});

test('towers and globes are to scale', () => {
  const skyline = BEATS.year[1](field, env(1280, 820));
  const heights = skyline.towers.map((/** @type {any} */ tower) => tower.at[1]);
  const top = (/** @type {number[]} */ list) => list.indexOf(Math.max(...list));
  assert.equal(top(heights), top(field.counts));
  assert.equal(snap.days[top(heights)].date, snap.peak.date);

  // Area compares the two days: radii differ by the root of their counts.
  const peak = BEATS.peak[0](field, env(1280, 820));
  const radiusOf = (/** @type {number} */ d) => {
    const own = [...field.day.keys()].filter((i) => field.day[i] === d);
    const xs = own.map((i) => peak.pos[i * 4 + 1]);
    return (Math.max(...xs) - Math.min(...xs)) / 2;
  };
  const peakDay = top(field.counts);
  const usual = [...new Set(field.day)].find((d) => d !== peakDay && peak.pos[field.day.indexOf(d) * 4 + 3] === peak.pos[field.day.indexOf(peakDay) * 4 + 3]);
  assert.ok(usual !== undefined);
  const ratio = (radiusOf(peakDay) / radiusOf(Number(usual))) ** 2;
  assert.ok(Math.abs(ratio / (field.counts[peakDay] / field.counts[Number(usual)]) - 1) < 0.05, `area ratio ${ratio}`);
});

test('the written stars are a fair sample of the sky', () => {
  for (const [width, height] of [[1280, 820], [620, 780]]) {
    const [asked, told] = [false, true].map((revealed) => BEATS.output[0](field, env(width, height, revealed)));
    const isLit = (/** @type {number} */ i) => told.col[i * 4] === Math.fround(palette.accent[0]);
    const lit = [...field.kind.keys()].filter(isLit);
    assert.ok(Math.abs(lit.length / field.n - 0.004) < 2 / field.n, 'as many light up as the share says');
    assert.ok(lit.every((i) => field.kind[i] === KIND.output));
    // Lighting up moves nothing, and nothing gives the answer away beforehand.
    for (let i = 0; i < told.pos.length; i += 1) if (i % 4 !== 3) assert.equal(told.pos[i], asked.pos[i]);
    assert.ok(lit.every((i) => asked.col[i * 4] === Math.fround(palette.ink[0])));
    // Each quarter of the stage holds the same share of both.
    const matrix = cameraMatrix(told.camera(0), width / height);
    const quarters = (/** @type {number[]} */ list) => {
      const held = [0, 0, 0, 0];
      let seen = 0;
      for (const i of list) {
        const p = project(matrix, [...told.pos.subarray(i * 4, i * 4 + 3)], width, height);
        if (p.depth < 0 || p.x < 0 || p.x > width || p.y < 0 || p.y > height) continue;
        held[Number(p.x > width / 2) + 2 * Number(p.y > height / 2)] += 1;
        seen += 1;
      }
      assert.ok(seen > list.length * 0.45, 'most of the sky is on the stage');
      return held.map((v) => v / seen);
    };
    const all = quarters([...field.kind.keys()]);
    quarters(lit).forEach((share, q) => assert.ok(Math.abs(share - all[q]) < 0.12, `quarter ${q}: ${share} of the lit, ${all[q]} of all`));
  }
});

test('the ending holds the eclipse alone in the middle before it moves aside', () => {
  const [limb, eclipse, finale] = BEATS.finale.map((/** @type {any} */ make) => make(field, env(1280, 820)));
  const at = (/** @type {any} */ shape, /** @type {number} */ t) => project(cameraMatrix(shape.camera(t), 1280 / 820), [0, 0, 0], 1280, 820);
  for (const [shape, t] of [[limb, 1], [eclipse, 0], [eclipse, eclipse.seconds]]) assert.ok(Math.abs(at(shape, t).x - 640) < 1);
  assert.ok(at(finale, 3).x < 500);
  assert.ok(limb.pos.every((/** @type {number} */ v, /** @type {number} */ i) => i % 4 > 1 || Math.abs(v) < 0.625), 'no ray is out yet');
  // The figure is whole when the last day is, and stays a while on its own.
  assert.deepEqual([eclipse.tally(0), eclipse.tally(eclipse.lit)], [0, 1]);
  assert.ok(eclipse.seconds - eclipse.lit >= 2);
  assert.ok(eclipse.flare(0) < 0.01 && eclipse.flare(eclipse.lit) > 0.99 && eclipse.flare(eclipse.seconds) < 0.05);
  const first = field.day.indexOf(0);
  const last = field.day.indexOf(field.counts.length - 1);
  assert.ok(eclipse.delay[first] < 0.2 && eclipse.delay[last] > 1.6, 'the year goes around in order');
  // One picture all the way: rays only grow out of the limb.
  assert.deepEqual(eclipse.pos, finale.pos);
  assert.deepEqual([limb.cast, eclipse.cast, finale.cast], ['eclipse', 'eclipse', 'eclipse']);
});

test('the eclipse shines where the year was used and stays dark where it was not', () => {
  /** Turns past twelve o'clock of every particle standing off the limb. @param {any} of */
  const turns = (of) => {
    const dealt = dealParticles(of);
    const { pos } = BEATS.finale.at(-1)(dealt, env(1280, 820, true, of));
    const out = [];
    for (let i = 0; i < dealt.n; i += 1) if (Math.hypot(pos[i * 4], pos[i * 4 + 1]) > 0.63) out.push((1.25 - Math.atan2(pos[i * 4 + 1], pos[i * 4]) / (Math.PI * 2)) % 1);
    return { out, dealt };
  };
  const long = turns(snap);
  const opens = long.dealt.firstDay / long.dealt.span;
  assert.ok(opens > 0.3, 'the history starts well into the year');
  assert.ok(long.out.every((v) => v > opens - 0.01), 'no light before the first day');
  // One day would be a sliver, so it opens into a fan around its own date.
  const one = turns(OTHERS[0].of);
  const at = (one.dealt.calendar[0] + 0.5) / one.dealt.span;
  const widest = Math.max(...one.out.map((v) => Math.abs(((v - at + 1.5) % 1) - 0.5)));
  assert.ok(widest > 0.08 && widest < 0.2, `${widest}`);
});

test('the card\'s art keeps its rays off the figures at the foot', () => {
  const { art } = cardLayout('4:5');
  /** @param {number} up @param {number} down */
  const placed = (up, down) => {
    const at = placeArt(art, [0, up, 0, 0, 0, -down, 0, 0], 80, 1550);
    const unit = at.size / 3.2;
    const middle = at.y + at.size / 2;
    assert.ok(middle - up * unit > 79 && middle + down * unit < 1551, `${up}/${down}`);
    return at;
  };
  assert.equal(placed(1.5, 1).y, art.y, 'rays that fit leave it alone');
  assert.equal(placed(0.7, 1.5).size, art.size, 'room above is used first');
  assert.ok(placed(1.56, 1.56).size < art.size);
});

test('the paid plate is one of as many as the return says', () => {
  const [one] = OTHERS;
  for (const multiple of [1, 1.4, 12, 60, 61, 1014, 90_000]) {
    const of = { ...one.of, value: { multiple, paidUsd: 1, usageUsd: multiple } };
    const dealt = dealParticles(of);
    const shape = BEATS.value[0](dealt, env(1280, 820, true, of));
    let paid = 0;
    for (let i = 0; i < dealt.n; i += 1) if (Math.abs(shape.pos[i * 4 + 3] - 0.009) < 1e-6) paid += 1;
    assert.ok(paid >= 9, `${multiple}x leaves the payment ${paid} dots`);
    if (multiple < 5000) assert.ok(Math.abs(dealt.n / paid / (1 + multiple) - 1) < 0.05, `${multiple}x drawn as ${dealt.n / paid - 1}`);
    const span = Math.max(...shape.pos.filter((/** @type {number} */ _v, /** @type {number} */ i) => i % 4 === 1));
    assert.ok(span < 1.2, `${multiple}x stays on the stage`);
  }
});

test('the camera matrix and the label projection agree with plain geometry', () => {
  const cam = { eye: [0, 0, 4], look: [0, 0, 0], roll: 0, fov: Math.PI / 2, shift: [0, 0] };
  const m = cameraMatrix(cam, 2);
  const at = (/** @type {number[]} */ p) => { const q = project(m, p, 800, 400); return [Math.round(q.x), Math.round(q.y), Math.round(q.depth * 100) / 100]; };
  assert.deepEqual(at([0, 0, 0]), [400, 200, 4]);
  // At distance 4 a right-angle lens sees 4 units up; one unit is 50 of 200 pixels.
  assert.deepEqual(at([0, 1, 0]), [400, 150, 4]);
  assert.deepEqual(at([1, 0, 0]), [450, 200, 4]);
  assert.deepEqual(at([0, 0, 2]), [400, 200, 2]);
  assert.ok(project(m, [0, 0, 5], 800, 400).depth < 0, 'behind the camera');
  const moved = project(cameraMatrix({ ...cam, shift: [0.5, 0.25] }, 2), [0, 0, 0], 800, 400);
  assert.deepEqual([Math.round(moved.x), Math.round(moved.y)], [600, 150]);

  const turned = turn(cam, Math.PI / 2, 0);
  assert.ok(Math.abs(turned.eye[0] - 4) < 1e-9 && Math.abs(turned.eye[2]) < 1e-9);
  assert.ok(turn(cam, 0, 9).eye[1] < 4, 'never tips over the top');
  const to = { ...cam, eye: [2, 0, 0], focus: 1, aperture: 0, fog: 0 };
  assert.deepEqual(mixCamera({ ...cam, focus: 1, aperture: 0, fog: 0 }, to, 0.5).eye, [1, 0, 2]);
  assert.equal(mixCamera(null, to, 0), to);
});

test('the camera drifts, slows and comes to rest', () => {
  assert.equal(drift(5), 5);
  let last = 0;
  for (let t = 0; t < 60; t += 0.5) { assert.ok(drift(t) >= last); last = drift(t); }
  assert.equal(drift(40), drift(400));
});

test('a tunnel is left forwards, faster and faster, and out through its side', () => {
  const [tunnel] = beatsOf('agent', snap);
  for (const [width, height] of [[1280, 820], [720, 620], [620, 900], [2200, 900]]) {
    const lanes = tunnel(field, env(width, height));
    let last = lanes.flow.speed * lanes.flow.pace(0);
    for (let t = 0; t <= 9; t += 0.5) { const speed = lanes.flow.speed * lanes.flow.pace(t); assert.ok(speed >= last); last = speed; }
    for (let x = 0.05; x <= 1; x += 0.05) { const speed = rushSpeed(last, x); assert.ok(speed > last); last = speed; }
    assert.ok(Math.abs(rushSpeed(2, 1) - RUSH_SPEED) < 1e-9);
    const leaving = lanes.camera(6, 1);
    const see = (/** @type {any} */ cam, /** @type {number[]} */ p) => project(cameraMatrix(cam, width / height), p, width, height);
    for (const id of snap.chapterIds.slice(snap.chapterIds.indexOf('agent') + 1)) {
      const next = BEATS[id][0](field, env(width, height));
      const goal = next.camera(0);
      const { at, loop, camera } = turnOut(leaving, next, lanes.flow, width / height);
      const which = `${id} at ${width}x${height}`;
      for (const p of [[1, 0.2, -3], [-0.4, 0.9, 0], [0.7, -0.7, -12]]) {
        const [before, after] = [see(leaving, p), see(camera, [p[2] + at[0], p[1] + at[1], at[2] - p[0]])];
        assert.ok(Math.hypot(before.x - after.x, before.y - after.y) < 0.5, `${which}: turning the tunnel shows`);
      }
      let was = swing(camera, goal, 0);
      let back = 0;
      for (let t = 0.05; t <= SWING_SECONDS + 0.01; t += 0.05) {
        const now = swing(camera, goal, t);
        const { far } = facing(was);
        const ahead = [0, 1, 2].reduce((sum, i) => sum + (now.eye[i] - was.eye[i]) * (was.look[i] - was.eye[i]), 0) / far;
        back -= Math.min(0, ahead) / far;
        was = now;
      }
      assert.ok(back < 0.06, `${which} backs away by ${back}`);
      was.eye.forEach((/** @type {number} */ v, /** @type {number} */ i) => assert.ok(Math.abs(v - goal.eye[i]) < 1e-9, `${which} arrives`));
      // Where the loop closes, both of its ends are out of the picture.
      const line = [goal.look[1], goal.look[2]];
      for (const x of [loop[0], loop[0] - loop[1]]) {
        const end = see(goal, [x, ...line]);
        assert.ok(end.depth < 0 || end.x < 0 || end.x > width, `${which}: the loop shows an end`);
      }
    }
  }
});

test('out of a tunnel every particle runs on and slows into its own place', () => {
  const loop = [8.9, 17];
  for (let from = loop[0] - loop[1] + 0.01; from < loop[0]; from += 0.37) {
    for (const place of [-2.5, 0, 2.5]) {
      for (const speed of [9.75, 13, 16.25]) {
        for (const seed of [0.001, 0.01]) {
          const at = (/** @type {number} */ t) => runOn(from, place, speed, seed, loop, t);
          const which = `from ${from.toFixed(2)} to ${place} at ${speed}`;
          assert.ok(Math.abs(at(0)[0] - from) < 1e-6, `${which} starts where it was`);
          assert.ok(Math.abs((at(0)[1] - at(0.001)[1]) / 0.001 / speed - 1) < 0.02, `${which} starts as fast as it was`);
          let last = at(0);
          for (let t = 0.02; t <= 3.3; t += 0.02) {
            const now = at(t);
            assert.ok(now[1] <= last[1] + 1e-9, `${which} turns back at ${t.toFixed(2)}s`);
            assert.ok(now[0] >= last[0] - 1e-9 || last[0] > loop[0] - 1, `${which} jumps at ${last[0]}`);
            last = now;
          }
          assert.ok(Math.abs(last[0] - place) < 1e-6 && Math.abs(last[1]) < 1e-9, `${which} arrives`);
        }
      }
    }
  }
});

test('only a picture that runs along x lends its outline to the stream', () => {
  const streams = snap.chapterIds.filter((/** @type {string} */ id) => outline(BEATS[id].at(-1)(field, env(1280, 820))));
  assert.deepEqual(streams, ['tools', 'models']);
  const river = BEATS.tools[0](field, env(1280, 820));
  const { edges, from, width } = outline(river);
  const slot = (/** @type {number} */ i) => Math.round(((river.pos[i * 4] - from) / width) * (edges.length / 2 - 1)) * 2;
  assert.ok(edges.every(Number.isFinite));
  let outside = 0;
  for (let i = 0; i < field.n; i += 1) if (river.pos[i * 4 + 1] < edges[slot(i)] - 0.02 || river.pos[i * 4 + 1] > edges[slot(i) + 1] + 0.02) outside += 1;
  assert.ok(outside < field.n * 0.01, `${outside} of ${field.n} lie outside`);
});

test('the stage races out of the tunnel first, and a second request cuts the race short', (context) => {
  /** @type {Array<(now: number) => void>} */
  const queue = [];
  const real = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (/** @type {any} */ run) => queue.push(run);
  context.after(() => { globalThis.requestAnimationFrame = real; });
  const canvas = plainCanvas();
  let seen = 0;
  const stage = createStage({ canvas, reduceMotion: () => false, onFrame: (/** @type {any} */ view) => { seen = view.t; return []; }, onDrawn() {} });
  let now = 0;
  /** @param {number} seconds */
  const run = (seconds) => { for (const end = now + seconds * 1000; now < end;) { now += 40; queue.shift()?.(now); } };
  const [lanes] = beatsOf('agent', snap).map((/** @type {any} */ beat) => beat(field, env(1280, 820)));
  const [river] = BEATS.tools.map((/** @type {any} */ beat) => beat(field, env(1280, 820)));
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  assert.equal(stage.show(lanes), 0);
  run(2);
  const wait = stage.show(river, false, true);
  assert.ok(wait > 1 && wait < 2, 'the words are told how long to hold back');
  run(wait - 0.3);
  assert.deepEqual([stage.time, seen], [0, 0], 'nothing of the next chapter is due yet');
  run(0.8);
  assert.ok(stage.time > 0.2 && stage.time < 0.8);

  assert.equal(stage.show(lanes), 0);
  run(2);
  stage.show(river, false, true);
  run(0.4);
  assert.equal(stage.show(river, false, true), 0);
  run(0.2);
  assert.ok(stage.time > 0.1, 'already on its way');
  assert.equal(stage.show(lanes), 0);
  run(2);
  assert.equal(stage.show(river), 0, 'going back does not race ahead');
});

test('a chapter asked for while still landing takes over from where the shot is', (context) => {
  const run = handCrank(context);
  /** @type {any} */
  let view = null;
  const stage = createStage({ canvas: plainCanvas(), reduceMotion: () => false, onFrame: (/** @type {any} */ next) => { view = next; return []; }, onDrawn() {} });
  const [lanes] = beatsOf('agent', snap).map((/** @type {any} */ beat) => beat(field, env(1280, 820)));
  const [river] = BEATS.tools.map((/** @type {any} */ beat) => beat(field, env(1280, 820)));
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(lanes);
  run(50);
  stage.show(river, false, true);
  run(45);
  assert.ok(stage.time > 0.2 && stage.time < 1, 'out of the tunnel, not there yet');
  const at = () => { const p = view.project([0.6, 0.3, 0]); return [p.x, p.y]; };
  const before = at();
  stage.show(BEATS.peak.at(-1)(field, env(1280, 820)));
  run(1);
  at().forEach((v, i) => assert.ok(Math.abs(v - before[i]) < 12, `jumped from ${before} to ${at()}`));
});

test('the lanes become the next picture without the screen going dark', () => {
  const [lanes] = beatsOf('agent', snap).map((/** @type {any} */ beat) => beat(field, env(320, 200)));
  const [river] = BEATS.tools.map((/** @type {any} */ beat) => beat(field, env(320, 200)));
  // Each lane is one tool's, in proportion.
  /** @type {Map<string, Set<number>>} */
  const carried = new Map();
  for (let i = 0; i < field.n; i += 1) {
    const lane = (Math.atan2(lanes.pos[i * 4 + 1], lanes.pos[i * 4]) * 40).toFixed(0);
    if (!carried.has(lane)) carried.set(lane, new Set());
    carried.get(lane)?.add(field.tool[i]);
  }
  assert.ok([...carried.values()].filter((tools) => tools.size === 1).length > carried.size * 0.6);

  /** @type {any} */
  let page = null;
  const ctx = new Proxy({}, {
    get: (_target, name) => (name === 'createImageData' ? pen.createImageData : name === 'putImageData' ? (/** @type {any} */ next) => { page = next; } : () => {}),
    set: () => true
  });
  /** @type {any} */
  const canvas = { width: 0, height: 0, getContext: () => ctx };
  const engine = createFlatEngine(canvas);
  const goal = river.camera(0);
  const leaving = lanes.camera(6, 1);
  const out = turnOut(leaving, river, lanes.flow, 1.6);
  const still = { swirl: 0, out: null, tint: 0, width: 320, height: 200, pointer: [0, 0, 0], quiet: [0, 0, -9, -9], light: false, ink: [1, 1, 1], lineFade: 0, plates: [] };
  /** The light on screen. @param {any} frame */
  const lit = (frame) => { engine.render({ ...still, ...frame }); let sum = 0; for (let i = 3; i < page.data.length; i += 4) sum += page.data[i]; return sum; };
  engine.deal(field);
  engine.aim(lanes, undefined);
  const before = lit({ t: 1e6, flowT: 6, camera: leaving });
  engine.tint(river);
  assert.ok(lit({ t: 1e6, flowT: 6, camera: leaving, tint: 1 }) > before * 0.9);
  engine.aim(river, { ...still, t: 1e6, flowT: 6, tint: 1 }, out.at);
  const after = lit({ t: 1e6, flowT: 0, camera: goal });
  for (let t = 0; t <= 3.2; t += 0.2) {
    const camera = swing(out.camera, goal, t);
    // Part of the light is still on its way in from the side.
    assert.ok(lit({ t, flowT: 0, camera, out }) > Math.min(before, after) * 0.55, `dark at ${t.toFixed(1)}s`);
  }
});

test('a stage out of sight lets go of its full-size picture and draws again on return', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  /** @type {Array<(now: number) => void>} */
  const queue = [];
  const { requestAnimationFrame: ask, cancelAnimationFrame: drop } = globalThis;
  Object.assign(globalThis, { requestAnimationFrame: (/** @type {any} */ run) => queue.push(run), cancelAnimationFrame: () => { queue.length = 0; } });
  context.after(() => { Object.assign(globalThis, { requestAnimationFrame: ask, cancelAnimationFrame: drop }); });
  const canvas = plainCanvas();
  const stage = createStage({ canvas, reduceMotion: () => false, onFrame: () => [], onDrawn() {} });
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(BEATS.finale.at(-1)(field, env(1280, 820)));
  queue.shift()?.(40);
  assert.deepEqual([canvas.width, canvas.height], [1280, 820]);
  stage.setActive(false);
  context.mock.timers.tick(3000);
  assert.equal(canvas.width, 1280, 'a glance elsewhere costs nothing');
  stage.setActive(true);
  stage.setActive(false);
  context.mock.timers.tick(4100);
  assert.deepEqual([canvas.width, canvas.height], [1, 1]);
  stage.setActive(true);
  queue.shift()?.(9000);
  assert.deepEqual([canvas.width, canvas.height], [1280, 820]);
});

test('the slowest machines trade detail for motion, and one covered window does not', (context) => {
  /** @type {Array<(now: number) => void>} */
  const queue = [];
  const { requestAnimationFrame: ask } = globalThis;
  globalThis.requestAnimationFrame = (/** @type {any} */ run) => queue.push(run);
  context.after(() => { globalThis.requestAnimationFrame = ask; });
  /** @param {(frame: number) => number} gap Milliseconds between frames. @param {number} frames */
  const widthAfter = (gap, frames) => {
    queue.length = 0;
    const canvas = plainCanvas();
    const stage = createStage({ canvas, reduceMotion: () => false, onFrame: () => [], onDrawn() {} });
    stage.resize(1280, 820);
    stage.setField(field);
    stage.setActive(true);
    stage.show(BEATS.finale.at(-1)(field, env(1280, 820)));
    let now = 40;
    for (let i = 0; i < frames; i += 1) { queue.shift()?.(now); now += gap(i); }
    return canvas.width;
  };
  assert.ok(widthAfter(() => 400, 40) < 1280, 'two frames a second');
  assert.equal(widthAfter((i) => (i === 20 ? 9000 : 16), 100), 1280);
});

for (const [why, gpu] of /** @type {Array<[string, any]>} */ ([
  ['without float targets', { getExtension: () => null }],
  // Every call answers with nothing, so no program ever links.
  ['that refuses a shader', new Proxy({}, { get: (_target, name) => (name === 'getExtension' ? () => ({}) : name === 'isContextLost' ? () => false : () => null) })]
])) test(`a GPU ${why} hands over to a 2D canvas of its own`, (context) => {
  context.mock.method(console, 'warn', () => {});
  const run = handCrank(context);
  /** Like a real one, it only ever gives out the first kind of context asked for. @returns {any} */
  const sticky = () => {
    let first = '';
    return {
      width: 0, height: 0, on: {}, addEventListener(/** @type {string} */ name, /** @type {any} */ run) { this.on[name] = run; }, cloneNode: sticky, replaceWith(/** @type {any} */ next) { shown = next; },
      getContext(/** @type {string} */ kind) { first ||= kind; return first !== kind ? null : kind === '2d' ? pen : gpu; }
    };
  };
  /** @type {any} */
  let shown = sticky();
  const first = shown;
  let frames = 0;
  const stage = createStage({ canvas: shown, reduceMotion: () => false, onFrame: () => { frames += 1; return []; }, onDrawn() {} });
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(BEATS.finale.at(-1)(field, env(1280, 820)));
  run(3);
  assert.notEqual(shown, first);
  assert.deepEqual([frames, shown.width, shown.height], [3, 1280, 820]);

  // The GPU going away later is no concern of the 2D picture.
  first.on.webglcontextlost({ preventDefault() {} });
  run(3);
  assert.equal(frames, 6);
});

test('a cleared stage asks for no more frames until it has something to show', (context) => {
  const run = handCrank(context);
  let frames = 0;
  const stage = createStage({ canvas: plainCanvas(), reduceMotion: () => false, onFrame: () => { frames += 1; return []; }, onDrawn() {} });
  const picture = BEATS.finale.at(-1)(field, env(1280, 820));
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(picture);
  run(3);
  stage.clear();
  stage.point(40, 40);
  stage.resize(1000, 700);
  run(3);
  assert.equal(frames, 3);
  stage.setField(field);
  stage.show(picture);
  run(3);
  assert.ok(frames > 3);
});

test('a picture at rest keeps drawing for as long as the story plays', (context) => {
  const run = handCrank(context);
  let frames = 0;
  let playing = false;
  const stage = createStage({ canvas: plainCanvas(), reduceMotion: () => false, onFrame: () => { frames += 1; return []; }, onDrawn() {}, busy: () => playing });
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(BEATS.tools.at(-1)(field, env(1280, 820)));
  run(1000);
  const settled = frames;
  run(10);
  assert.equal(frames, settled, 'nothing moves, nothing is drawn');
  playing = true;
  stage.wake();
  run(300);
  assert.equal(frames, settled + 300);
  playing = false;
  run(10);
  assert.ok(frames <= settled + 301);
});

test('a story that moves on while drawing still draws once per frame', (context) => {
  /** @type {Array<(now: number) => void>} */
  let queue = [];
  const { requestAnimationFrame: ask } = globalThis;
  globalThis.requestAnimationFrame = (/** @type {any} */ run) => queue.push(run);
  context.after(() => { globalThis.requestAnimationFrame = ask; });
  let frames = 0;
  const picture = BEATS.tools.at(-1)(field, env(1280, 820));
  // As playback does it: the next chapter is asked for from inside a frame.
  /** @type {any} */
  const stage = createStage({ canvas: plainCanvas(), reduceMotion: () => false, onFrame: () => [], onDrawn() { frames += 1; if (frames % 5 === 0) stage.show(picture); } });
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(picture);
  for (let i = 1; i <= 20; i += 1) {
    const due = queue;
    queue = [];
    for (const run of due) run(i * 16);
  }
  assert.equal(frames, 20);
});

test('a GPU that comes back shows the chapter the story has moved on to', (context) => {
  const run = handCrank(context);
  const canvas = plainCanvas();
  /** @type {string[]} */
  const seen = [];
  const stage = createStage({ canvas, reduceMotion: () => false, onFrame: () => [], onDrawn() {} });
  /** @param {string} id */
  const picture = (id) => { const shape = BEATS[id].at(-1)(field, env(1280, 820)); return { ...shape, camera: (/** @type {number} */ t) => { seen.push(id); return shape.camera(t); } }; };
  stage.resize(1280, 820);
  stage.setField(field);
  stage.setActive(true);
  stage.show(picture('tools'));
  run(2);
  canvas.on.webglcontextlost({ preventDefault() {} });
  stage.show(picture('finale'));
  run(2);
  seen.length = 0;
  canvas.on.webglcontextrestored();
  run(2);
  assert.deepEqual([...new Set(seen)], ['finale']);
});

test('every chapter speaks in every language with nothing left unfilled', () => {
  for (const locale of Object.keys(MESSAGES)) {
    /** @param {string} key @param {any} [vars] */
    const t = (key, vars) => translate(locale, key, vars || {});
    const fmt = createFormat({
      locale, formatTokens: (/** @type {number} */ v) => `${Math.round(v / 1e6)}M`, formatDuration: (/** @type {number} */ ms) => `${ms}ms`, formatMoney: (/** @type {number} */ v) => `$${v}`, clientLabel: String
    });
    const names = { project: String, session: String, device: String };
    const others = [
      snap, { ...snap, isYear: false, rangeId: 'rolling365' },
      { ...snap, activeDays: 1, streak: { ...snap.streak, length: 1 }, tools: snap.tools.slice(0, 1), relay: { ...snap.relay, switches: 1 }, devices: [{ name: 'A', pct: 60 }, { name: 'B', pct: 40 }], peak: { ...snap.peak, beatenMonth: null, sessionCount: 1 } },
      ...[3, 30].map((maxConcurrent) => ({ ...snap, agent: { ...snap.agent, maxConcurrent }, devices: [{ name: 'A', pct: 60 }, { name: 'B', pct: 40 }] })),
      { ...snap, relay: { ...snap.relay, switches: 0 }, peak: { ...snap.peak, beatenMonth: { month: '2026-05', tokens: 5 } } }
    ];
    for (const id of snap.chapterIds) {
      assert.ok(t(/** @type {any} */ (CHAPTER_NAMES)[id]).length > 0);
      for (const of of others) {
        for (const [revealed, guess] of /** @type {Array<[boolean, number | null]>} */ ([[false, null], [true, null], [true, of.clock.peakHour], [true, (of.clock.peakHour + 1) % 24], [true, (of.clock.peakHour + 12) % 24]])) {
          const told = tell(id, { t, fmt, snap: of, field, revealed, guess, names });
          const words = JSON.stringify(told);
          assert.ok(told.headline.length > 0);
          assert.doesNotMatch(words, /[{]\w+[}]|undefined|NaN|dashboard\.recap/, `${locale} ${id}: ${words}`);
        }
      }
    }
  }
});

test('with several devices the busiest moment is one device\'s', () => {
  for (const locale of Object.keys(MESSAGES)) {
    const t = (/** @type {string} */ key, /** @type {any} */ vars) => translate(locale, key, vars);
    const fmt = createFormat({ locale, formatTokens: String, formatDuration: String, formatMoney: String, clientLabel: String });
    /** @param {number} maxConcurrent @param {any[]} devices */
    const notes = (maxConcurrent, devices) => tell('agent', { t, fmt, snap: { ...snap, agent: { hours: 1, maxConcurrent, longestMs: 0 }, devices, cost: null }, field, revealed: true, guess: null, names: {} }).notes;
    for (const count of [3, 30]) {
      const [[one], [several]] = [notes(count, [{}]), notes(count, [{}, {}])];
      assert.ok(one.includes(count) && several.includes(count), locale);
      assert.notEqual(one, several, `${locale} ${count}`);
    }
  }
});

test('a hidden name is hidden wherever it is told', () => {
  const t = (/** @type {string} */ key, /** @type {any} */ vars) => translate('en', key, vars);
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: String, formatMoneyInFull: String, clientLabel: String });
  const shared = { ...snap, devices: [{ name: 'Real name', pct: 60 }, { name: 'Other', pct: 40 }] };
  const masked = { project: () => 'P', session: () => 'S', device: () => 'D' };
  const named = [...snap.projects.top.map((/** @type {any} */ p) => p.name), ...snap.peak.sessions.map((/** @type {any} */ s) => s.title), 'Real name'];
  for (const id of snap.chapterIds) {
    const told = tell(id, { t, fmt, snap: shared, field, revealed: true, guess: null, names: masked });
    const said = JSON.stringify([told.headline, told.notes, told.list, id === 'projects' ? told.labels : null]);
    for (const name of named) assert.ok(!said.includes(`"${name}`) && !said.includes(`${name} accounts`), `${id} says ${name}`);
  }
});

test('one tool ran everything only when nothing else did', () => {
  const t = (/** @type {string} */ key) => key;
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: String, formatMoneyInFull: String, clientLabel: String });
  const headline = (/** @type {number} */ pct) => tell('tools', { t, fmt, snap: { ...snap, tools: [{ ...snap.tools[0], pct }] }, field, revealed: true, guess: null, names: { project: String, session: String, device: String } }).headline;
  assert.equal(headline(100), 'dashboard.recap.tools.solo');
  assert.equal(headline(10), 'dashboard.recap.tools.title');
});

test('labels are named for places the pictures have', () => {
  const t = (/** @type {string} */ key) => key;
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: String, clientLabel: String });
  for (const id of snap.chapterIds) {
    const { labels } = tell(id, { t, fmt, snap, field, revealed: true, guess: null, names: { project: String, session: String, device: String } });
    const shape = /** @type {any} */ (BEATS)[id].at(-1)(field, env(1280, 820));
    for (const anchor of shape.anchors) assert.ok(labels[anchor.id], `${id} has no words for ${anchor.id}`);
  }
});

test('a wrong guess is measured the short way around the clock', () => {
  /** @type {any[]} */
  const said = [];
  const t = (/** @type {string} */ key, /** @type {any} */ vars) => { said.push([key.split('.').pop(), vars?.count]); return key; };
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: String, clientLabel: String });
  const at = (/** @type {number} */ peakHour, /** @type {number} */ guess) => {
    said.length = 0;
    tell('clock', { t, fmt, snap: { ...snap, clock: { ...snap.clock, peakHour } }, field, revealed: true, guess, names: { project: String, session: String, device: String } });
    return said.find(([key]) => ['off', 'offOne', 'exact'].includes(key));
  };
  assert.deepEqual(at(23, 1), ['off', 2]);
  assert.deepEqual(at(0, 23), ['offOne', 1]);
  assert.deepEqual(at(9, 21), ['off', 12]);
  assert.equal(at(9, 9)[0], 'exact');
});

test('the running total walks from the first day to the whole year', () => {
  assert.equal(yearSoFar(snap, field, 0).date, snap.firstActiveDate);
  assert.equal(yearSoFar(snap, field, 1).date, snap.lastActiveDate);
  assert.ok(Math.abs(yearSoFar(snap, field, 1).tokens / snap.totalTokens - 1) < 1e-9);
  assert.ok(Math.abs(yearSoFar(snap, field, 1).cost / snap.cost.total - 1) < 1e-9);
  let last = 0;
  for (let p = 0; p <= 1; p += 0.01) { const { tokens } = yearSoFar(snap, field, p); assert.ok(tokens >= last); last = tokens; }
});

test('the card\'s own words carry no project, session or money, and its boxes stay on it', () => {
  const t = (/** @type {string} */ key, /** @type {any} */ vars) => translate('en', key, vars || {});
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: (/** @type {number} */ v) => `$${v}`, clientLabel: String });
  const told = tell('finale', { t, fmt, snap, field, revealed: true, guess: null, names: { project: String, session: String, device: String } });
  const words = JSON.stringify(told);
  for (const priv of [...snap.projects.top.map((/** @type {any} */ p) => p.name), 'Session ', '$']) assert.ok(!words.includes(`"${priv}`), priv);
  assert.equal(told.cardTitle, 'My 2026');
  assert.deepEqual(SIZES, { '4:5': { w: 1600, h: 2000 }, '1:1': { w: 1800, h: 1800 }, '16:9': { w: 2400, h: 1350 } });
  for (const ratio of Object.keys(SIZES)) {
    const { w, h, art, stats, pad } = cardLayout(ratio);
    assert.ok(art.y >= 0 && art.y + art.size <= h && art.x + art.size <= w + pad, ratio);
    assert.ok(stats.x >= pad && stats.x + stats.w <= w - pad + 1 && stats.y <= h - pad, ratio);
  }
});

test('the card\'s columns fit their words and the widest gives way', () => {
  const widths = (/** @type {number[]} */ natural, /** @type {number} */ total) => shareColumns(natural, total).map((/** @type {any} */ column) => column.w);
  assert.deepEqual(widths([100, 100, 100], 600), [200, 200, 200]);
  assert.deepEqual(widths([100, 200, 900], 600), [100, 200, 300]);
  assert.deepEqual(widths([100, 500, 500], 600), [100, 250, 250]);
  assert.deepEqual(shareColumns([100, 200, 900], 600).map((/** @type {any} */ column) => column.x), [0, 100, 300]);
});

test('the card tells only what its history can', () => {
  const t = (/** @type {string} */ key, /** @type {any} */ vars) => translate('en', key, vars || {});
  const fmt = createFormat({ locale: 'en', formatTokens: String, formatDuration: String, formatMoney: String, clientLabel: String });
  const names = (/** @type {any} */ of) => tell('finale', { t, fmt, snap: of, field, revealed: true, guess: null, names: { project: String, session: String, device: String } }).stats.map((/** @type {any} */ stat) => stat.name);
  const always = ['Active days', 'Longest streak', 'Top tool', 'Top model'];
  assert.deepEqual(names(snap), [...always, 'Sessions', 'Busiest hour', 'Busiest day', 'Tokens that day']);
  assert.equal(tell('finale', { t, fmt, snap: { ...snap, sessionCount: snap.clock.count + 209 }, field, revealed: true, guess: null, names: { project: String, session: String, device: String } }).stats[4].value, fmt.int(snap.clock.count + 209), 'sessions without a start time count too');
  assert.deepEqual(names({ ...snap, clock: null }), [...always, 'Busiest day', 'Tokens that day'], 'too few sessions to say when');
  assert.deepEqual(names({ ...snap, clock: null, activeDays: 1 }), always, 'one day is no busiest day');
});

test('the mark reaches past the name as far above as below', () => {
  let px = 0;
  let own = false;
  /** @type {any[]} */
  const drawn = [];
  // A mark drawn 0.8 em tall and a little below its baseline, beside capitals of 0.7 em.
  const measure = (/** @type {string} */ text) => (own
    ? { width: px * 0.6, actualBoundingBoxAscent: px * 0.75, actualBoundingBoxDescent: px * 0.05, actualBoundingBoxLeft: -px * 0.04, actualBoundingBoxRight: px * 0.56 }
    : { width: px * 0.5 * text.length, actualBoundingBoxAscent: px * 0.7, actualBoundingBoxDescent: 0, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0 });
  const ctx = {
    set font(/** @type {string} */ value) { px = Number(/([\d.]+)px/.exec(value)?.[1]); own = value.includes('monospace'); },
    measureText: measure,
    fillText: (/** @type {string} */ text, /** @type {number} */ x, /** @type {number} */ y) => drawn.push({ x, y, ...measure(text) })
  };
  for (const toLeft of [false, true]) {
    drawn.length = 0;
    drawBrand(/** @type {any} */ (ctx), { font: 'Inter', size: 40, color: '#fff', x: 1000, y: 100, toLeft });
    const [mark, name] = drawn;
    const near = (/** @type {number} */ a, /** @type {number} */ b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ${b}`);
    const below = mark.y + mark.actualBoundingBoxDescent - name.y;
    const above = name.y - name.actualBoundingBoxAscent - (mark.y - mark.actualBoundingBoxAscent);
    near(above, below);
    near((above + below) / name.actualBoundingBoxAscent, 0.2);
    near(toLeft ? name.x + name.width : mark.x - mark.actualBoundingBoxLeft, 1000);
  }
});

test('money is on the card only while its owner leaves it there', () => {
  const view = require('node:fs').readFileSync(require.resolve(`${recap}/view`), 'utf8');
  assert.match(view, /cost: st\.snap\.cost && st\.cardCost \? .+ : ''/);
});

test('a story on screen holds its figures until they would read differently', () => {
  const props = (/** @type {number} */ tokens, /** @type {number} */ sessions = 100) => ({ history: { daily: [{ tokens }] }, sessionWeight: [sessions, sessions * 10] });
  const last = weigh(props(1000));
  assert.equal(outgrown(weigh(props(1000)), last), false);
  assert.equal(outgrown(weigh(props(1010)), last), false, 'live usage does not interrupt');
  assert.equal(outgrown(weigh(props(1000, 160)), last), true, 'sessions still loading');
  assert.equal(outgrown(weigh(props(0, 0)), last), true, 'another source');
  assert.equal(outgrown(weigh({ ...props(1000), values: { 2026: { multiple: 3 } } }), last), true);
  assert.equal(outgrown(weigh({ ...props(1000), history: { daily: [{ tokens: 1000, cost: 3 }] } }), last), true, 'prices have arrived');
  assert.ok(weigh({}).every((/** @type {number} */ v) => v === 0));
});

test('brand colours stay visible on either surface', () => {
  const ink = [0.9, 0.9, 0.95];
  assert.deepEqual(legible([0, 0, 0], false, ink), ink);
  assert.deepEqual(legible([0, 0, 0], true, ink), [0, 0, 0]);
  assert.deepEqual(legible([1, 1, 1], true, [0.1, 0.1, 0.1]), [0.1, 0.1, 0.1]);
  const teal = [0.29, 0.64, 0.69];
  assert.deepEqual(legible(teal, false, ink), teal);
  assert.ok(legible([0.1, 0.1, 0.4], false, ink)[2] > 0.4);
});

test('holding a formation uses its settled positions and colours on both engines', () => {
  const { engine, writes } = gpuFixture();
  const pos = new Float32Array([1, 2, 3, 0.01]);
  const col = new Float32Array([0.8, 0.9, 1, 0.5]);
  const origin = new Float32Array([9, 8, 7, 0.006]);
  const originCol = new Float32Array([0.8, 0.9, 1, 0]);
  const opening = { pos, col, delay: new Float32Array([0]), origin, originCol };
  engine.deal({ n: 1, seed: new Float32Array(4) });
  writes.length = 0;
  engine.aim(opening, null);
  assert.equal(writes[0], origin, 'starting a flight uses origin positions');
  assert.equal(writes[1], originCol, 'starting a flight uses origin colours');
  writes.length = 0;
  engine.aim(opening, undefined);
  assert.equal(writes[0], pos, 'holding uses settled positions');
  assert.equal(writes[1], col, 'holding uses settled colours');

  const flat = createFlatEngine(plainCanvas());
  const seen = /** @type {number[]} */ ([]);
  const flatPen = new Proxy(pen, {
    get: (target, name) => (name === 'putImageData' ? (/** @type {{ data: Uint8ClampedArray }} */ img) => {
      seen.push(img.data.reduce((sum, v, idx) => sum + (idx % 4 === 3 ? v : 0), 0));
    } : target[name])
  });
  const flatCanvas = plainCanvas();
  flatCanvas.getContext = (/** @type {string} */ kind) => (kind === '2d' ? flatPen : null);
  const flatHeld = createFlatEngine(flatCanvas);
  const frame = {
    t: 0, flowT: 0, swirl: 0, width: 80, height: 80, light: false, ink: [1, 1, 1], quiet: [0, 0, -9, -9],
    camera: { eye: [0, 0, 3], look: [0, 0, 0], roll: 0, fov: 0.7, focus: 3, aperture: 0, shift: [0, 0], fog: 0 }
  };
  const visible = { pos: new Float32Array([0, 0, 0, 0.08]), col: new Float32Array([1, 1, 1, 1]), delay: new Float32Array([0]), origin: new Float32Array([5, 0, 0, 0.08]), originCol: new Float32Array([1, 1, 1, 0]) };
  flatHeld.deal({ n: 1, seed: new Float32Array(4) });
  flatHeld.aim(visible, null);
  flatHeld.render(frame);
  flatHeld.aim(visible, undefined);
  flatHeld.render(frame);
  assert.equal(seen[0], 0, 'flat flight starts from originCol alpha 0');
  assert.ok(seen[1] > 0, 'flat hold renders settled pos and col immediately');
  assert.ok(flat);
});

test('sameField recognizes session-only snapshot updates and rejects history changes', () => {
  const daily = Array.from({ length: 14 }, (_, i) => ({
    date: addDays('2026-06-01', i), tokens: 20_000_000, cost: 20, activeTimeMs: 3_600_000,
    perClient: { codex: { tokens: 20_000_000, cost: 20 } },
    perModel: { 'gpt-5': { tokens: 20_000_000, cost: 20 } },
    cacheReadTokens: 16_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000
  }));
  const sessions = Array.from({ length: 30 }, (_, i) => ({
    title: `S${i}`, totalTokens: 500_000, costUsd: 0.5, client: 'codex', projectLabel: i % 2 ? 'app' : 'api',
    startedAt: `${addDays('2026-06-01', i % 14)}T10:00:00Z`
  }));
  const before = buildRecapSnapshot({ daily }, { todayKey: TODAY, sessions: [] });
  const withSessions = buildRecapSnapshot({ daily }, { todayKey: TODAY, sessions });
  assert.equal(sameField(before, withSessions), true);
  assert.ok(withSessions.chapterIds.length > before.chapterIds.length);
  const grown = buildRecapSnapshot({ daily: daily.map((d, i) => (i === 0 ? { ...d, tokens: d.tokens + 1 } : d)) }, { todayKey: TODAY, sessions });
  assert.equal(sameField(withSessions, grown), false);
});

test('opening particle assembly survives late session loads and replays when returning to the cover', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  /** @param {string} tag */
  function makeNode(tag) {
    /** @type {Set<string>} */
    const classes = new Set();
    /** @type {any[]} */
    const children = [];
    /** @type {Record<string, any>} */
    const attrs = {};
    /** @type {Record<string, Array<(e?: any) => void>>} */
    const listeners = {};
    const node = {
      tagName: tag.toUpperCase(),
      dataset: /** @type {Record<string, string>} */ ({}),
      style: { setProperty() {} },
      classList: {
        add(/** @type {string[]} */ ...names) { for (const name of names) classes.add(name); },
        remove(/** @type {string[]} */ ...names) { for (const name of names) classes.delete(name); },
        toggle(/** @type {string} */ name, /** @type {boolean} */ force) {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains: (/** @type {string} */ name) => classes.has(name)
      },
      offsetWidth: 80,
      offsetHeight: 20,
      get className() { return [...classes].join(' '); },
      set className(/** @type {string} */ value) {
        classes.clear();
        for (const token of String(value).split(/\s+/).filter(Boolean)) classes.add(token);
      },
      children,
      append(/** @type {any[]} */ ...items) { children.push(...items); },
      replaceChildren(/** @type {any[]} */ ...items) { children.length = 0; children.push(...items); },
      setAttribute(/** @type {string} */ key, /** @type {string} */ value) { attrs[key] = value; },
      getAttribute(/** @type {string} */ key) { return attrs[key] ?? null; },
      addEventListener(/** @type {string} */ name, /** @type {(e?: any) => void} */ fn) { (listeners[name] ||= []).push(fn); },
      contains: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
      getContext: () => ({
        font: '', textAlign: '', textBaseline: '',
        measureText: () => ({ width: 200, actualBoundingBoxAscent: 100 }),
        setTransform() {}, fillText() {},
        getImageData: () => ({ data: new Uint8ClampedArray(900 * 400 * 4).fill(255) })
      }),
      click() { for (const fn of listeners.click || []) fn({}); }
    };
    return node;
  }
  /** @param {any} root @param {(n: any) => boolean} pred @returns {any[]} */
  function findAll(root, pred) {
    /** @type {any[]} */
    const out = [];
    for (const child of root.children || []) {
      if (pred(child)) out.push(child);
      out.push(...findAll(child, pred));
    }
    return out;
  }

  /** @param {boolean} withWorker */
  function harness(withWorker) {
    /** @type {any[]} */
    const workers = [];
    /** @type {Array<() => void>} */
    const idles = [];
    /** @type {any[][]} */
    const calls = [];
    let stageTime = 0;
    const stage = {
      size: { width: 1200, height: 780 },
      get time() { return stageTime; },
      warm() { calls.push(['warm']); },
      preload(/** @type {any} */ layout) { calls.push(['preload', layout]); },
      setField(/** @type {any} */ f) { calls.push(['setField', f]); },
      clear() { calls.push(['clear']); },
      wake() { calls.push(['wake']); },
      setLook() {},
      setQuiet() {},
      show(/** @type {any} */ shape, /** @type {boolean} */ hold, /** @type {boolean} */ onward) {
        calls.push(['show', Boolean(hold), Boolean(onward), shape]);
        if (!hold) stageTime = 0;
        return 0;
      },
      resize(/** @type {number} */ w, /** @type {number} */ h) {
        const changed = stage.size.width !== w || stage.size.height !== h;
        stage.size = { width: w, height: h };
        return changed;
      },
      setActive(/** @type {boolean} */ on) { calls.push(['setActive', on]); }
    };
    let dealCount = 0;
    const formationsApi = require(`${recap}/formations`);
    const formations = {
      ...formationsApi,
      dealParticles(/** @type {any} */ of) {
        dealCount += 1;
        return formationsApi.dealParticles(of, 1000);
      }
    };
    const container = makeNode('section');
    const window = /** @type {any} */ ({
      innerWidth: 1200, innerHeight: 780,
      TokenMonitorRecapModel: require(`${recap}/model`),
      TokenMonitorRecapFormations: formations,
      TokenMonitorRecapStage: { createStage: () => stage },
      TokenMonitorRecapStory: require(`${recap}/story`),
      TokenMonitorRecapCard: require(`${recap}/card`)
    });
    const document = {
      hidden: false, activeElement: null,
      createElement: makeNode,
      createElementNS: (/** @type {string} */ _ns, /** @type {string} */ tag) => makeNode(tag),
      createRange: () => ({ selectNodeContents() {}, getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) }),
      addEventListener() {}
    };
    const WorkerClass = withWorker ? class {
      constructor() {
        this.messages = /** @type {any[]} */ ([]);
        this.terminated = false;
        workers.push(this);
      }
      postMessage(/** @type {any} */ msg) { this.messages.push(msg); }
      terminate() { this.terminated = true; }
    } : undefined;
    const context = vm.createContext({
      window, document,
      Worker: WorkerClass,
      getComputedStyle: () => ({ color: 'rgb(230, 235, 245)', backgroundColor: 'rgb(80, 140, 255)', fontFamily: 'sans-serif', getPropertyValue: () => '1' }),
      requestIdleCallback: (/** @type {() => void} */ fn) => { idles.push(fn); return idles.length; },
      cancelIdleCallback() {},
      setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}
    });
    vm.runInContext(fs.readFileSync(require.resolve(`${recap}/view`), 'utf8'), context);
    const controller = window.TokenMonitorRecapView.createRecapController({
      container,
      t: (/** @type {string} */ key, /** @type {any} */ vars) => translate('en', key, vars || {}),
      getTodayKey: () => TODAY,
      formatTokens: String, formatDuration: String, formatCost: String, formatCostInFull: String,
      clientLabel: (/** @type {string} */ id) => id, clientIcon: () => '', vendorColor: () => '#4ea1ff',
      reduceMotion: () => false
    });
    const root = container.children[0];
    const bar = root.children[5];
    const dots = () => findAll(bar, (n) => n.classList.contains('recap-stop'));
    const daily = Array.from({ length: 14 }, (_, i) => ({
      date: addDays('2026-06-01', i), tokens: 20_000_000, cost: 20, activeTimeMs: 3_600_000,
      perClient: { codex: { tokens: 20_000_000, cost: 20 } },
      perModel: { 'gpt-5': { tokens: 20_000_000, cost: 20 } },
      cacheReadTokens: 16_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000
    }));
    const sessions = Array.from({ length: 30 }, (_, i) => ({
      title: `S${i}`, totalTokens: 500_000, costUsd: 0.5, client: 'codex', projectLabel: i % 2 ? 'app' : 'api',
      startedAt: `${addDays('2026-06-01', i % 14)}T10:00:00Z`
    }));
    /** @param {{ sessions?: any[], daily?: any[], lookKey?: string }} [o] */
    const props = (o = {}) => {
      const list = o.sessions ?? [];
      return {
        history: { daily: o.daily ?? daily },
        sessions: () => list,
        sessionWeight: [list.length, list.reduce((s, r) => s + r.totalTokens, 0)],
        titlesKey: 'true', deviceNames: {}, namesKey: '{}', sourceKey: 1, deviceId: 'all',
        values: {}, yearNotes: null, locale: 'en', formatKey: 'USD:compact', lookKey: o.lookKey ?? 'dark'
      };
    };
    return { controller, root, dots, workers, idles, calls, props, sessions, daily, formationsApi, get dealCount() { return dealCount; }, setTime: (/** @type {number} */ t) => { stageTime = t; } };
  }

  // 1. Sessions arrive AFTER opening worker finishes: keep the gathering flight running.
  {
    const h = harness(true);
    h.controller.update(h.props({ sessions: [] }));
    h.controller.setActive(true);
    const w = h.workers[0];
    const openMsg = w.messages.find((/** @type {any} */ m) => m.id === 'open');
    const dealt = h.formationsApi.dealParticles(w.messages[0].snap, 1000);
    const layout = BEATS.open[0].layout(dealt, { ...openMsg.options, snap: w.messages[0].snap });
    w.onmessage({ data: { ticket: openMsg.ticket, field: dealt, layout } });
    const initialDots = h.dots().length;
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [false]);
    assert.equal(h.root.classList.contains('is-held'), false);

    h.setTime(0.2);
    h.calls.length = 0;
    h.controller.update(h.props({ sessions: h.sessions }));
    assert.equal(h.calls.length, 0, 'late sessions must not reset the field or call show({ hold: true })');
    assert.equal(h.dealCount, 0, 'existing particle field is reused without re-dealing');
    assert.equal(h.root.classList.contains('is-held'), false);
    assert.ok(h.dots().length > initialDots, 'chapter bar adds newly available session chapters');
    assert.equal(w.terminated, true, 'worker carrying stale sessionless snap is retired');
    h.idles.at(-1)?.();
    assert.equal(h.workers.length, 2, 'next beat prepares with updated snap');
    assert.equal(h.workers[1].messages[0].field, dealt, 'fresh worker reuses the dealt field');

    // Leaving Recap while still on open and returning replays the opening gather without re-dealing.
    h.setTime(5);
    h.controller.setActive(false);
    h.calls.length = 0;
    h.controller.update(h.props({ sessions: h.sessions }));
    h.controller.setActive(true);
    assert.deepEqual(h.calls.filter((c) => c[0] === 'setField'), [], 'returning with unchanged data keeps GPU field');
    assert.deepEqual(h.calls.filter((c) => c[0] === 'clear' || c[0] === 'show').map((c) => c.slice(0, 2)), [['clear'], ['show', false]]);
    assert.equal(h.dealCount, 0);

    // Moving to a later chapter, leaving Recap, and returning still holds that chapter.
    h.dots()[1].click();
    h.setTime(4);
    h.controller.setActive(false);
    h.calls.length = 0;
    h.controller.update(h.props({ sessions: h.sessions }));
    h.controller.setActive(true);
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [true]);
  }

  // 2. Sessions arrive BEFORE opening worker finishes: keep the in-flight worker and still animate.
  {
    const h = harness(true);
    h.controller.playFromStart();
    h.controller.update(h.props({ sessions: [] }));
    h.controller.setActive(true);
    const w = h.workers[0];
    const openMsg = w.messages.find((/** @type {any} */ m) => m.id === 'open');
    h.controller.update(h.props({ sessions: h.sessions }));
    assert.equal(w.terminated, false, 'do not cancel the opening worker when only sessions arrive');
    assert.equal(h.workers.length, 1);

    const dealt = h.formationsApi.dealParticles(w.messages[0].snap, 1000);
    const layout = BEATS.open[0].layout(dealt, { ...openMsg.options, snap: w.messages[0].snap });
    w.onmessage({ data: { ticket: openMsg.ticket, field: dealt, layout } });
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [false]);
    assert.equal(h.root.classList.contains('is-held'), false);
    assert.equal(w.terminated, true, 'retire the worker once opening lands so next beat gets the new snap');
    const expectedChapters = buildRecapSnapshot({ daily: h.daily }, { todayKey: TODAY, sessions: h.sessions }).chapterIds;
    assert.ok(expectedChapters.includes('clock') && expectedChapters.includes('projects'), 'fixture unlocks clock and projects chapters');
    assert.deepEqual(
      h.dots().map((/** @type {any} */ node) => node.children[0]?.textContent),
      expectedChapters.map((/** @type {string} */ id) => translate('en', /** @type {any} */ (CHAPTER_NAMES)[id], {})),
      'opening bar already includes session chapters'
    );
  }

  // 3. Genuine history growth during mid-flight open does not snap to digits; after settling it holds.
  {
    const h = harness(false);
    h.controller.update(h.props({ sessions: h.sessions }));
    h.controller.setActive(true);
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [false]);
    h.setTime(0.4);
    h.calls.length = 0;
    const grown = h.daily.map((d, i) => (i === 0 ? { ...d, tokens: d.tokens * 2 } : d));
    h.controller.update(h.props({ sessions: h.sessions, daily: grown }));
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [false], 'mid-flight growth keeps the assembly animation');
    h.setTime(4);
    h.calls.length = 0;
    const grownMore = grown.map((d, i) => (i === 0 ? { ...d, tokens: d.tokens * 2 } : d));
    h.controller.update(h.props({ sessions: h.sessions, daily: grownMore }));
    assert.deepEqual(h.calls.filter((c) => c[0] === 'show').map((c) => c[1]), [true], 'settled open updates in place');
  }
});

test('targetFps scales the adaptive quality threshold so steady 30 fps recording keeps full resolution while slow frames still adapt', (context) => {
  const engineApi = require(`${recap}/engine`);
  const realCreateEngine = engineApi.createEngine;
  const realRaf = globalThis.requestAnimationFrame;
  const realDpr = globalThis.devicePixelRatio;
  /** @type {Array<{ width: number, height: number }>} */
  let rendered = [];
  engineApi.createEngine = (/** @type {any} */ canvas) => ({
    kind: 'gpu',
    canvas,
    deal() {},
    aim() {},
    tint() {},
    render(/** @type {{ width: number, height: number }} */ frame) { rendered.push({ width: frame.width, height: frame.height }); },
    rest() {},
    dispose() {}
  });
  globalThis.devicePixelRatio = 1;
  context.after(() => {
    engineApi.createEngine = realCreateEngine;
    globalThis.requestAnimationFrame = realRaf;
    globalThis.devicePixelRatio = realDpr;
  });

  /** @param {number | undefined} targetFps @param {number} stepMs @param {number} frames */
  const measure = (targetFps, stepMs, frames) => {
    rendered = [];
    /** @type {Array<(now: number) => void>} */
    const queue = [];
    globalThis.requestAnimationFrame = (/** @type {any} */ run) => queue.push(run);
    const stage = createStage({
      canvas: plainCanvas(),
      reduceMotion: () => false,
      onFrame: () => [],
      onDrawn() {},
      busy: () => true,
      targetFps
    });
    const picture = BEATS.tools.at(-1)(field, env(1920, 1080));
    stage.resize(1920, 1080);
    stage.setField(field);
    stage.setActive(true);
    stage.show(picture);
    let now = 0;
    for (let i = 0; i < frames; i += 1) {
      now += stepMs;
      queue.shift()?.(now);
    }
    return rendered.at(-1);
  };

  assert.deepEqual(measure(30, 1000 / 30, 150), { width: 1920, height: 1080 }, 'steady 30 fps export retains full resolution');
  const slowExport = measure(30, 60, 100);
  assert.ok(slowExport && slowExport.width < 1920 && slowExport.height < 1080, `sustained slow export should adapt down (got ${JSON.stringify(slowExport)})`);
  const slowInteractive = measure(undefined, 1000 / 30, 150);
  assert.ok(slowInteractive && slowInteractive.width < 1920, 'interactive 60 fps stage still adapts down at 30 fps');
});
