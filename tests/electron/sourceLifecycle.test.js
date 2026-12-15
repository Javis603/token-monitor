// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSourceLifecycle, observeHostStats } = require('../../src/electron/sourceLifecycle.mts');

/** @typedef {Parameters<ReturnType<typeof createSourceLifecycle>['select']>[0]} Source */
/** @typedef {{ start(): Promise<unknown>, stop(): Promise<unknown> }} Hub */
/** @typedef {Parameters<typeof createSourceLifecycle<{hub: Hub}>>[0]} Host */

function gate() {
  /** @type {() => void} */
  let release = () => assert.fail('uninitialized');
  /** @type {Promise<void>} */
  const promise = new Promise(resolve => { release = () => resolve(undefined); });
  return { promise, release };
}

/** @param {Partial<Host>} [overrides] */
function fixture(overrides = {}) {
  let generation = 0;
  /** @type {string[]} */
  const events = [];
  /** @type {Hub | null} */
  let running = null;
  /** @type {((error: Error) => void)[]} */
  const failures = [];
  const lifecycle = createSourceLifecycle({
    generation: () => generation,
    stopConsumers() { events.push('detach'); },
    async stopCloud() {},
    async stopHost() {
      const old = running;
      running = null;
      if (old) await old.stop();
    },
    createHost(fail) {
      failures.push(fail);
      return { hub: {
        async start() { events.push('bind'); },
        async stop() { events.push('close'); }
      } };
    },
    publishHost({ hub }) { running = hub; events.push('host'); },
    hostFailed() { running = null; events.push('fallback'); },
    startLocal() { events.push('local'); },
    startClient() { events.push('client'); },
    async startCloud() { events.push('icloud'); },
    refreshShared() { events.push('shared'); },
    reconcileSubscriptions() { events.push('subscriptions'); },
    reportError() { events.push('error'); },
    ...overrides
  });
  /** @param {Source} source */
  function select(source) {
    generation++;
    lifecycle.select(source);
    return lifecycle.pending;
  }
  return { events, failures, lifecycle, select };
}

/** @type {Source[]} */
const modes = ['local', 'client', 'host', 'icloud'];
for (const from of modes) {
  for (const to of modes) {
    test(`switching ${from} to ${to} stops the previous source and activates one destination`, async () => {
      const f = fixture();
      await f.select(from);
      f.events.length = 0;
      const transition = f.select(to);
      assert.deepEqual([...f.events], from === 'host' ? ['detach', 'close'] : ['detach'], 'detach the old source synchronously');
      await transition;
      assert.deepEqual(f.events, [
        'detach', ...(from === 'host' ? ['close'] : []), ...(to === 'host' ? ['bind'] : []), to,
        ...(to === 'host' || to === 'client' ? ['shared'] : []), 'subscriptions'
      ]);
      assert.equal(f.lifecycle.pending, null);
    });
  }
}

test('queued edits only bind the final host and never wait for subscription network I/O', async () => {
  const network = gate();
  const f = fixture({ reconcileSubscriptions: () => network.promise });
  try {
    void f.select('host');
    await f.select('host');
    await f.select('client');
    assert.deepEqual(f.events, ['detach', 'detach', 'bind', 'host', 'shared', 'detach', 'close', 'client', 'shared']);
  } finally {
    network.release();
  }
});

for (const outcome of ['replace', 'secret', 'client', 'failure', 'quit']) {
  test(`a pending host cannot publish or start local fallback after ${outcome}`, async () => {
    const entered = gate();
    const bind = gate();
    let attempt = 0;
    const f = fixture({
      createHost(fail) {
        const id = ++attempt;
        f.failures.push(fail);
        return { hub: {
          async start() {
            if (id !== 1) return;
            entered.release();
            await bind.promise;
            if (outcome === 'failure') throw new Error('port occupied');
          },
          async stop() { f.events.push(`release-${id}`); }
        } };
      }
    });
    void f.select('host');
    await entered.promise;
    f.events.length = 0;
    if (outcome === 'quit') f.lifecycle.close();
    else if (outcome === 'client') void f.select('client');
    else {
      if (outcome === 'replace') void f.select('local');
      void f.select('host');
    }
    bind.release();
    await f.lifecycle.pending;
    f.failures[0](new Error('late worker error'));
    const expected = outcome === 'quit' ? [] : [outcome === 'client' ? 'client' : 'host', 'shared', 'subscriptions'];
    if (outcome !== 'failure') expected.unshift('release-1');
    assert.deepEqual(f.events.filter(event => event !== 'detach'), expected);
  });
}

test('current host failure falls back locally and a subsequent selection can bind', async () => {
  const f = fixture();
  await f.select('host');
  f.events.length = 0;
  f.failures[0](new Error('worker exited'));
  await f.select('host');
  assert.deepEqual(f.events, ['fallback', 'local', 'detach', 'bind', 'host', 'shared', 'subscriptions']);
});

test('a switch while stopping iCloud waits for the old writer, then skips the superseded bind', async () => {
  const writer = gate();
  const f = fixture({ stopCloud: () => writer.promise });
  void f.select('host');
  const final = f.select('client');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...f.events], ['detach', 'detach']);
  writer.release();
  await final;
  assert.deepEqual(f.events.slice(2), ['client', 'shared', 'subscriptions']);
});

test('a cancelled iCloud startup cannot reconcile subscriptions for the next source', async () => {
  const start = gate();
  const entered = gate();
  const f = fixture({ startCloud() { entered.release(); return start.promise; } });
  void f.select('icloud');
  await entered.promise;
  const final = f.select('local');
  start.release();
  await final;
  assert.deepEqual(f.events, ['detach', 'detach', 'local', 'subscriptions']);
});

test('a replacement waits for a closing host even if the intermediate selection was skipped', async () => {
  const stop = gate();
  let first = true;
  const f = fixture({
    async stopHost() {
      if (!first) return;
      first = false;
      await stop.promise;
    }
  });
  void f.select('local');
  const latest = f.select('host');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([...f.events], ['detach', 'detach']);
  stop.release();
  await latest;
  assert.deepEqual(f.events.slice(2), ['bind', 'host', 'shared', 'subscriptions']);
});

test('a failed start is reported and does not poison the next switch', async () => {
  const f = fixture({ async startCloud() { throw new Error('store unavailable'); } });
  await f.select('icloud');
  await f.select('host');
  assert.deepEqual(f.events, ['detach', 'error', 'detach', 'bind', 'host', 'shared', 'subscriptions']);
});

for (const action of ['initial', 'push', 'detach']) {
  test(`Host initial read respects ${action} before it completes`, async () => {
    const read = gate();
    /** @type {number[]} */
    const values = [];
    /** @type {(stats: number) => void} */
    let publish = () => assert.fail('not subscribed');
    const stop = observeHostStats({
      onStats(listener) { publish = listener; return () => {}; },
      async getStats() { await read.promise; return 1; }
    }, value => values.push(value), error => assert.fail(String(error)));
    if (action === 'detach') stop();
    if (action !== 'initial') publish(2);
    read.release();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(values, action === 'initial' ? [1] : action === 'push' ? [2] : []);
  });
}

test('a superseded worker releases its real SQLite Hub and port before a same-port secret change', async t => {
  const { createHub } = require('../../src/electron/embeddedHub');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'tm-rebind-'));
  const bound = gate();
  const resume = gate();
  let port = 0;
  /** @type {Hub[]} */
  const workers = [];
  /** @type {string[]} */
  const installed = [];
  t.after(async () => {
    resume.release();
    await Promise.allSettled(workers.map(worker => worker.stop()));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const f = fixture({
    createHost(onFailure) {
      const secret = port ? 'second' : 'first';
      const worker = createHub({
        port, host: '127.0.0.1', secret, deployment: 'app', onFailure,
        dataFile: path.join(dir, 'hub-devices.json')
      });
      workers.push(worker);
      return { hub: {
        async start() {
          const actual = await worker.start();
          if (!port) {
            port = Number(actual);
            bound.release();
            await resume.promise;
          } else assert.equal(actual, port);
        },
        stop: () => worker.stop()
      } };
    },
    publishHost() { installed.push('listening'); },
    hostFailed() { bound.release(); installed.push('failed'); }
  });
  void f.select('host');
  await bound.promise;
  const next = f.select('host');
  resume.release();
  await next;
  assert.equal(workers.length, 2);
  assert.deepEqual(installed, ['listening']);
  const read = (/** @type {string} */ secret) => fetch(`http://127.0.0.1:${port}/api/stats`, {
    headers: { authorization: `Bearer ${secret}`, connection: 'close' }
  });
  const denied = await read('first');
  assert.equal(denied.ok, false);
  await denied.text();
  const accepted = await read('second');
  assert.equal(accepted.status, 200);
  await accepted.json();
});

for (const stage of ['devices', 'subscriptions']) {
  test(`a stalled iCloud ${stage} discovery releases selection and a later switch still drains writes`, async t => {
    const { createIcloudSyncRuntime } = require('../../src/electron/icloudSyncRuntime');
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const read = gate();
    const write = gate();
    const entered = gate();
    const publications = /** @type {string[]} */ ([]);
    const runtime = createIcloudSyncRuntime({
      reconcileMs: 0, watchFactory: () => null,
      store: {
        async discoverDevices() {
          if (stage === 'devices') { entered.release(); await read.promise; }
          return { records: [], errors: [] };
        },
        async discoverSubscriptions() {
          if (stage === 'subscriptions') { entered.release(); await read.promise; }
          return { winner: null, errors: [] };
        },
        close: () => write.promise
      },
      onStats: () => publications.push('stats')
    });
    let active = false;
    const f = fixture({
      async startCloud() { active = true; await runtime.start(); },
      async stopCloud() { if (active) await runtime.stop(); }
    });
    const turn = () => new Promise(resolve => setImmediate(resolve));
    try {
      void f.select('icloud');
      await entered.promise;
      t.mock.timers.tick(15_000);
      await turn();
      assert.equal(f.lifecycle.pending, null, 'a stats read can return while the file is still downloading');
      assert.equal(runtime.getStatus().lastErrorCategory, 'icloud-discovery-timeout');
      void f.select('local');
      t.mock.timers.tick(15_000);
      await turn();
      assert.ok(!f.events.includes('local'), 'an accepted write still owns the store');
      write.release();
      await turn();
      assert.ok(f.events.includes('local'));
      read.release();
      await turn();
      assert.deepEqual(publications, []);
    } finally {
      write.release();
      read.release();
      await runtime.stop();
    }
  });
}

test('iCloud discovery can finish after the deadline without starting a concurrent reader', async t => {
  const { createIcloudSyncRuntime } = require('../../src/electron/icloudSyncRuntime');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const read = gate();
  const entered = gate();
  let discoveries = 0;
  let adopted = 0;
  const runtime = createIcloudSyncRuntime({
    reconcileMs: 0, watchFactory: () => null,
    store: {
      async discoverDevices() {
        discoveries++;
        entered.release();
        await read.promise;
        return { records: [], errors: [] };
      },
      async discoverSubscriptions() {
        return { winner: { subscriptions: [] }, revisionToken: 'current', errors: [] };
      }
    },
    onSubscriptions: () => { adopted++; }
  });
  try {
    const start = runtime.start();
    await entered.promise;
    t.mock.timers.tick(15_000);
    await start;
    assert.equal(runtime.getStatus().lastErrorCategory, 'icloud-discovery-timeout');
    const refresh = runtime.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(discoveries, 1);
    assert.equal(adopted, 0);
    read.release();
    await refresh;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(discoveries, 2, 'one queued reconciliation runs after the first read settles');
    assert.equal(adopted, 1);
    assert.equal(runtime.getStatus().lastErrorCategory, '');
  } finally {
    read.release();
    await runtime.stop();
  }
});
