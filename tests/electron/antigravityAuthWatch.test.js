// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createAntigravityAuthWatcher } = require('../../src/electron/providers/antigravity/authWatch');
const { createLimitsHistoryStore } = require('../../src/electron/limits/historyStore');
const { createDefaultSettings } = require('../../src/electron/settings/defaults.mts');
const { rendererSettings } = require('../fixtures/rendererSettings');

/** @param {Record<string, string>} [env] */
function makeFakeWatchEnv(env = {}) {
  /** @type {Map<string, { listener: (eventType: string, filename: string | Buffer | null) => void, emitter: EventEmitter, closed: boolean }>} */
  const watched = new Map();
  /** @param {string} dir */
  const missing = new Set();
  /** @param {string} dir @param {any} optsOrListener @param {any} maybeListener */
  function watch(dir, optsOrListener, maybeListener) {
    if (missing.has(dir)) {
      /** @type {NodeJS.ErrnoException} */
      const err = new Error(`ENOENT: ${dir}`);
      err.code = 'ENOENT';
      throw err;
    }
    const listener = typeof optsOrListener === 'function' ? optsOrListener : maybeListener;
    const emitter = new EventEmitter();
    const record = { listener, emitter, closed: false };
    watched.set(dir, record);
    return Object.assign(emitter, {
      close() {
        record.closed = true;
      }
    });
  }
  return { env, watched, missing, watch };
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('auth watcher admits only exact auth filenames and ignores unrelated or missing filenames', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home');
  const geminiDir = path.join(homeDir, '.gemini');
  const antigravityDir = path.join(geminiDir, 'antigravity');
  const daemonDir = path.join(antigravityDir, 'daemon');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  let calls = 0;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 20,
    cooldownMs: 40,
    onSwitch: () => { calls += 1; }
  });
  watcher.start();
  assert.equal(watcher.isActive(), true);
  assert.deepEqual([...fake.watched.keys()].sort(), [geminiDir, antigravityDir, daemonDir, cliDir].sort());

  // Ignored noise.
  fake.watched.get(geminiDir)?.listener('change', 'cli.log');
  fake.watched.get(geminiDir)?.listener('change', 'conversation_summaries.db-wal');
  fake.watched.get(geminiDir)?.listener('change', null);
  fake.watched.get(daemonDir)?.listener('change', 'hub_abc.json');
  fake.watched.get(antigravityDir)?.listener('change', 'other.pbtxt');
  fake.watched.get(cliDir)?.listener('change', 'other_state.pbtxt');
  await sleep(50);
  assert.equal(calls, 0);

  // Admitted auth-state files across all four directories.
  /** @type {Array<[string, string]>} */
  const admitted = [
    [geminiDir, 'antigravity-unified-session'],
    [geminiDir, 'google_accounts.json'],
    [geminiDir, 'oauth_creds.json'],
    [antigravityDir, 'antigravity_state.pbtxt'],
    [daemonDir, 'hub_12345.json'],
    [cliDir, 'jetski_state.pbtxt']
  ];
  for (const [dir, file] of admitted) {
    /** @type {number} */
    const before = calls;
    fake.watched.get(dir)?.listener('rename', file);
    await sleep(60);
    assert.equal(calls, before + 1, `expected ${file} in ${dir} to trigger onSwitch`);
  }

  watcher.stop();
  assert.equal(watcher.isActive(), false);
  for (const entry of fake.watched.values()) assert.equal(entry.closed, true);
});

test('auth watcher coalesces burst writes, schedules one trailing cooldown call, and cancels on stop', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-burst');
  const geminiDir = path.join(homeDir, '.gemini');
  const fake = makeFakeWatchEnv();
  const firedAt = [];
  let fakeNow = 1000;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 25,
    cooldownMs: 120,
    now: () => fakeNow,
    onSwitch: () => { firedAt.push(fakeNow); }
  });
  watcher.start();
  const emit = (/** @type {string} */ file) => fake.watched.get(geminiDir)?.listener('change', file);

  // Burst within debounce -> single call.
  emit('google_accounts.json');
  emit('oauth_creds.json');
  emit('antigravity-unified-session');
  await sleep(45);
  assert.equal(firedAt.length, 1);

  // Multiple events inside cooldown -> one trailing call at cooldown expiry.
  fakeNow = 1030;
  emit('google_accounts.json');
  await sleep(35);
  assert.equal(firedAt.length, 1);
  fakeNow = 1050;
  emit('oauth_creds.json');
  await sleep(120);
  assert.equal(firedAt.length, 2);

  // Pending event cancelled on stop().
  fakeNow = 2000;
  emit('google_accounts.json');
  watcher.stop();
  await sleep(60);
  assert.equal(firedAt.length, 2);
});

test('auth watcher tolerates ENOENT directories and watcher error events', () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-missing');
  const geminiDir = path.join(homeDir, '.gemini');
  const antigravityDir = path.join(geminiDir, 'antigravity');
  const daemonDir = path.join(antigravityDir, 'daemon');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  fake.missing.add(daemonDir);
  fake.missing.add(cliDir);

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    onSwitch: () => {}
  });
  assert.doesNotThrow(() => watcher.start());
  assert.equal(fake.watched.has(geminiDir), true);
  assert.equal(fake.watched.has(daemonDir), false);
  assert.doesNotThrow(() => fake.watched.get(geminiDir)?.emitter.emit('error', new Error('EPERM')));
  watcher.stop();
});

test('historyStore skips rememberedLocal rows without recording points or failure markers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-hist-remembered-'));
  const store = createLimitsHistoryStore(path.join(dir, 'history.sqlite'), {
    now: () => Date.parse('2026-12-24T01:00:00.000Z')
  });
  t.after(async () => {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const rememberedRow = {
    provider: 'antigravity',
    accountKey: 'agy-rem',
    accountEmail: 'rem@example.com',
    source: 'cli',
    status: 'ok',
    stale: false,
    rememberedLocal: true,
    updatedAt: '2026-12-24T00:55:00.000Z',
    windows: [
      { label: 'Gemini Weekly', kind: 'weekly', usedPercent: 50, remainingPercent: 50, resetsAt: '2026-12-28T00:00:00.000Z' }
    ]
  };
  await store.record('local', { providers: [rememberedRow] });
  const queried = await store.query('local', rememberedRow);
  assert.deepEqual(queried.windows[0].points, []);
});

test('defaults, renderer projection, and preload expose remembered signed-out account settings and forget IPC', async () => {
  const defaults = createDefaultSettings({
    env: {},
    platform: 'win32',
    getDefaultDeviceId: () => 'dev-1'
  });
  assert.equal(defaults.antigravityRememberSignedOutAccounts, false);

  const sampleAccounts = [
    {
      id: 'agy-a',
      provider: 'antigravity',
      accountKey: 'agy-a',
      accountEmail: 'a@example.com',
      accountLabel: 'Pro',
      source: 'cli',
      sourceDetail: '',
      lastSeenAt: '2026-12-24T00:00:00.000Z',
      active: false
    }
  ];
  const projected = rendererSettings(
    { ...defaults, antigravityRememberSignedOutAccounts: true },
    { antigravityRememberedAccounts: sampleAccounts }
  );
  assert.equal(projected.antigravityRememberSignedOutAccounts, true);
  assert.deepEqual(projected.antigravityRememberedAccounts, sampleAccounts);

  /** @type {Array<unknown[]>} */
  const calls = [];
  const bridges = new Map();
  const preload = require.resolve('../../src/electron/preload.js');
  vm.runInNewContext(fs.readFileSync(preload, 'utf8'), {
    require(/** @type {string} */ name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: bridges.set.bind(bridges) },
        ipcRenderer: {
          invoke: async (/** @type {unknown[]} */ ...args) => {
            calls.push(args);
            return { ok: true, removed: true, accounts: [] };
          }
        }
      };
    }
  });
  const api = bridges.get('tokenMonitor');
  await api.antigravity.forgetRememberedAccount('agy-a');
  await api.limits.forgetRememberedAccount('antigravity', 'agy-b');
  assert.deepEqual(calls, [
    ['limits:forgetRememberedAccount', 'antigravity', 'agy-a'],
    ['limits:forgetRememberedAccount', 'antigravity', 'agy-b']
  ]);
});

test('auth watcher attaches missing child dir when parent reports its creation', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-child-create');
  const geminiDir = path.join(homeDir, '.gemini');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  fake.missing.add(cliDir);
  let calls = 0;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 15,
    cooldownMs: 10,
    retryMs: 0,
    onSwitch: () => { calls += 1; }
  });
  watcher.start();
  assert.equal(fake.watched.has(cliDir), false);

  fake.missing.delete(cliDir);
  fake.watched.get(geminiDir)?.listener('rename', 'antigravity-cli');
  await sleep(40);
  assert.equal(fake.watched.has(cliDir), true);
  assert.equal(calls, 1);

  fake.watched.get(cliDir)?.listener('change', 'jetski_state.pbtxt');
  await sleep(40);
  assert.equal(calls, 2);

  watcher.stop();
  for (const entry of fake.watched.values()) assert.equal(entry.closed, true);
});

test('auth watcher watches ancestor when .gemini is missing and closes ancestor once attached', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-top-missing');
  const geminiDir = path.join(homeDir, '.gemini');
  const antigravityDir = path.join(geminiDir, 'antigravity');
  const daemonDir = path.join(antigravityDir, 'daemon');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  fake.missing.add(geminiDir);
  fake.missing.add(antigravityDir);
  fake.missing.add(daemonDir);
  fake.missing.add(cliDir);
  let calls = 0;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 15,
    cooldownMs: 10,
    retryMs: 0,
    onSwitch: () => { calls += 1; }
  });
  watcher.start();
  assert.equal(fake.watched.has(homeDir), true);
  assert.equal(fake.watched.has(geminiDir), false);

  fake.missing.clear();
  fake.watched.get(homeDir)?.listener('rename', '.gemini');
  await sleep(40);
  assert.equal(fake.watched.has(geminiDir), true);
  assert.equal(fake.watched.has(antigravityDir), true);
  assert.equal(fake.watched.has(daemonDir), true);
  assert.equal(fake.watched.has(cliDir), true);
  assert.equal(fake.watched.get(homeDir)?.closed, true);
  assert.equal(calls, 1);

  watcher.stop();
});

test('auth watcher retries missing directories on timer, cancels on stop, and rethrows unexpected errors', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-retry');
  const geminiDir = path.join(homeDir, '.gemini');
  const antigravityDir = path.join(geminiDir, 'antigravity');
  const daemonDir = path.join(antigravityDir, 'daemon');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  fake.missing.add(daemonDir);
  let calls = 0;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 10,
    cooldownMs: 10,
    retryMs: 25,
    onSwitch: () => { calls += 1; }
  });
  watcher.start();
  assert.equal(fake.watched.has(daemonDir), false);
  fake.missing.delete(daemonDir);
  await sleep(65);
  assert.equal(fake.watched.has(daemonDir), true);
  assert.equal(calls, 1);
  watcher.stop();

  // Stopping cancels retry timer so subsequent creation never attaches or fires.
  const fakeCancel = makeFakeWatchEnv();
  fakeCancel.missing.add(cliDir);
  let cancelCalls = 0;
  const cancelWatcher = createAntigravityAuthWatcher({
    env: fakeCancel.env,
    homeDir,
    watch: /** @type {any} */ (fakeCancel.watch),
    debounceMs: 10,
    cooldownMs: 10,
    retryMs: 25,
    onSwitch: () => { cancelCalls += 1; }
  });
  cancelWatcher.start();
  cancelWatcher.stop();
  fakeCancel.missing.delete(cliDir);
  await sleep(65);
  assert.equal(fakeCancel.watched.has(cliDir), false);
  assert.equal(cancelCalls, 0);

  // Unexpected watch error still throws.
  const boomWatcher = createAntigravityAuthWatcher({
    env: {},
    homeDir,
    watch: /** @type {any} */ (() => {
      /** @type {NodeJS.ErrnoException} */
      const err = new Error('EMFILE');
      err.code = 'EMFILE';
      throw err;
    }),
    onSwitch: () => {}
  });
  assert.throws(() => boomWatcher.start(), /EMFILE/);
  assert.equal(boomWatcher.isActive(), false);
});

test('auth watcher reattaches when a watched directory is removed and recreated', async () => {
  const homeDir = path.join(os.tmpdir(), 'fake-home-replace');
  const geminiDir = path.join(homeDir, '.gemini');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  const fake = makeFakeWatchEnv();
  let calls = 0;

  const watcher = createAntigravityAuthWatcher({
    env: fake.env,
    homeDir,
    watch: /** @type {any} */ (fake.watch),
    debounceMs: 10,
    cooldownMs: 10,
    retryMs: 0,
    onSwitch: () => { calls += 1; }
  });
  watcher.start();
  const firstCliWatcher = fake.watched.get(cliDir);
  assert.ok(firstCliWatcher);

  // Remove cliDir -> parent rename invalidates and closes the stale watcher.
  fake.missing.add(cliDir);
  fake.watched.get(geminiDir)?.listener('rename', 'antigravity-cli');
  assert.equal(firstCliWatcher.closed, true);

  // Recreate cliDir -> parent rename attaches a fresh watcher and subsequent writes fire onSwitch.
  fake.missing.delete(cliDir);
  fake.watched.get(geminiDir)?.listener('rename', 'antigravity-cli');
  const secondCliWatcher = fake.watched.get(cliDir);
  assert.ok(secondCliWatcher);
  assert.notEqual(secondCliWatcher, firstCliWatcher);
  assert.equal(secondCliWatcher.closed, false);

  await sleep(30);
  const callsBeforeEdit = calls;
  secondCliWatcher.listener('change', 'jetski_state.pbtxt');
  await sleep(35);
  assert.equal(calls, callsBeforeEdit + 1);
  watcher.stop();
});

test('auth watcher tracks real directory replacement on disk', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-auth-replace-'));
  const geminiDir = path.join(tempRoot, 'gemini');
  const cliDir = path.join(geminiDir, 'antigravity-cli');
  fs.mkdirSync(cliDir, { recursive: true });
  let calls = 0;
  const watcher = createAntigravityAuthWatcher({
    env: { GEMINI_CLI_HOME: geminiDir, ANTIGRAVITY_HOME: path.join(geminiDir, 'antigravity') },
    homeDir: tempRoot,
    debounceMs: 20,
    cooldownMs: 20,
    retryMs: 50,
    onSwitch: () => { calls += 1; }
  });
  t.after(() => {
    watcher.stop();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  watcher.start();
  fs.writeFileSync(path.join(cliDir, 'jetski_state.pbtxt'), 'a=1\n');
  await sleep(100);
  assert.ok(calls >= 1, 'expected initial write to trigger onSwitch');

  fs.rmSync(cliDir, { recursive: true, force: true });
  await sleep(60);
  fs.mkdirSync(cliDir, { recursive: true });
  await sleep(100);
  const callsAfterRecreate = calls;
  fs.writeFileSync(path.join(cliDir, 'jetski_state.pbtxt'), 'a=2\n');
  await sleep(150);
  assert.ok(calls > callsAfterRecreate, 'expected write after directory replacement to trigger onSwitch');
});
