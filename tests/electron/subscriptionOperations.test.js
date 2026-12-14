// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createSubscriptionOperations } = require('../../src/electron/subscriptions/operations.mts');

function gate() {
  let open = () => {};
  const promise = new Promise(resolve => { open = () => resolve(undefined); });
  return { promise, open };
}

function fixture() {
  const state = { hub: 'A', shared: true, version: 'v1', remote: 'v2', reads: 0, pushes: 0, now: 1_000_000 };
  const host = {
    currentHubIdentity: () => state.hub,
    subscriptionsAreShared: () => state.shared,
    subscriptionsDocumentFor: () => ({ updatedAt: state.version }),
    refreshSharedSubscriptionsNow: async () => {
      state.reads++;
      const changed = state.version !== state.remote;
      state.version = state.remote;
      return changed;
    },
    pushSettingsToRenderer: () => { state.pushes++; },
    now: () => state.now
  };
  const { queueSubscriptionOp: queue, maybeAdoptSharedSubscriptionRevision: observe } = createSubscriptionOperations(host);
  return {
    state, host, queue, observe,
    /** @param {string} revision */
    announce: revision => observe({ subscriptionsUpdatedAt: revision }),
    drain: () => queue(() => {})
  };
}

test('a slow hub and a rejected operation do not block other work', async () => {
  const { queue, state } = fixture();
  const hold = gate();
  const slow = queue(async () => { await hold.promise; throw new Error('hub down'); });
  const queued = queue(hub => hub);
  state.hub = 'B';
  assert.equal(await queue(hub => hub), 'B');
  hold.open();
  await assert.rejects(slow, /hub down/);
  assert.equal(await queued, 'A');
  state.hub = 'A';
  await assert.rejects(queue(() => { throw new Error('failed'); }), /failed/);
  assert.equal(await queue(() => 'ok'), 'ok');
});

test('a broadcast during a write or read is compared with what that operation leaves behind', async () => {
  for (const version of ['v1', 'v2']) {
    const { queue, state, announce, drain } = fixture();
    const hold = gate();
    const pending = queue(async () => { await hold.promise; state.version = version; });
    await Promise.resolve();
    announce('v2');
    hold.open();
    await pending;
    await drain();
    assert.equal(state.reads, version === 'v2' ? 0 : 1);
    assert.equal(state.pushes, state.reads);
    assert.equal(state.version, 'v2');
  }
});

test('a burst waiting behind a slow operation needs one current list before the next save', async () => {
  const { queue, state, announce } = fixture();
  const hold = gate();
  const pending = queue(() => hold.promise);
  await Promise.resolve();
  for (let i = 2; i <= 21; i++) {
    state.remote = 'v' + i;
    announce(state.remote);
  }
  const saveBase = queue(() => state.version);
  assert.equal(state.reads, 0);
  hold.open();
  await pending;
  assert.equal(await saveBase, 'v21');
  assert.equal(state.reads, 1);
  assert.equal(state.pushes, 1);
});

test('a failed or stale first answer can still catch up to the last queued notice', async () => {
  for (const first of ['v1', 'v2', 'rejected']) {
    const { host, state, announce, drain } = fixture();
    const read = host.refreshSharedSubscriptionsNow;
    host.refreshSharedSubscriptionsNow = () => {
      if (!state.reads && first === 'rejected') {
        state.reads++;
        return Promise.reject(new Error('read failed'));
      }
      state.remote = state.reads ? 'v3' : first;
      return read();
    };
    announce('v2');
    announce('v3');
    await drain();
    assert.equal(state.reads, 2);
    assert.equal(state.version, 'v3');
    assert.equal(state.pushes, first === 'v2' ? 2 : 1);
  }
});

test('a new stamp during a fetch is not folded into the snapshot already being read', async () => {
  const { host, state, announce, drain } = fixture();
  const read = host.refreshSharedSubscriptionsNow;
  const started = gate();
  const release = gate();
  host.refreshSharedSubscriptionsNow = async () => {
    const changed = await read();
    started.open();
    await release.promise;
    return changed;
  };
  announce('v2');
  await started.promise;
  state.remote = 'v3';
  announce('v3');
  release.open();
  await drain();
  assert.equal(state.reads, 2);
  assert.equal(state.version, 'v3');
});

test('a queued save separates notices even before the first read starts', async () => {
  const { state, queue, announce, drain } = fixture();
  announce('v2');
  const save = queue(() => {
    const base = state.version;
    state.remote = 'v3';
    return base;
  });
  announce('v3');
  assert.equal(await save, 'v2');
  await drain();
  assert.equal(state.version, 'v3');
  assert.equal(state.reads, 2);
});

test('a change of hub drops queued reads and the same revision can be fetched on the new hub', async () => {
  const { state, queue, announce, drain } = fixture();
  announce('v2');
  const old = queue(() => {});
  state.hub = 'B';
  announce('v2');
  await Promise.all([old, drain()]);
  assert.equal(state.reads, 1);
  assert.equal(state.pushes, 1);
});

test('only shared stats with a different string stamp trigger reads, with a one-minute retry floor', async () => {
  const { state, observe, announce, drain } = fixture();
  observe({});
  observe({ subscriptionsUpdatedAt: null });
  announce('v1');
  state.shared = false;
  announce('v2');
  state.shared = true;
  await drain();
  assert.equal(state.reads, 0);
  state.remote = 'v1';
  announce('v2');
  await drain();
  state.now += 59_999;
  announce('v2');
  await drain();
  assert.equal(state.reads, 1);
  assert.equal(state.pushes, 0);
  state.now++;
  announce('v2');
  await drain();
  assert.equal(state.reads, 2);
  state.remote = '';
  announce('');
  await drain();
  announce('');
  await drain();
  assert.equal(state.reads, 3);
  assert.equal(state.pushes, 1);
});

test('an unavailable hub gets bounded attempts and a later frame can recover', async () => {
  const { state, announce, drain } = fixture();
  state.remote = state.version;
  for (let i = 2; i <= 21; i++) announce('v' + i);
  await drain();
  assert.equal(state.reads, 2);
  state.remote = 'v21';
  announce('v21');
  await drain();
  assert.equal(state.reads, 2);
  state.now += 60_000;
  announce('v21');
  await drain();
  assert.equal(state.version, 'v21');
  assert.equal(state.pushes, 1);
});

test('leaving the hub mid-read prevents both publication and a follow-up read', async () => {
  const { state, announce, host, drain } = fixture();
  host.refreshSharedSubscriptionsNow = async () => {
    state.reads++;
    state.hub = 'B';
    return true;
  };
  announce('v2');
  announce('v3');
  await drain();
  assert.equal(state.reads, 1);
  assert.equal(state.pushes, 0);
});
