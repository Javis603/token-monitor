// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDesktopSubscriptions } = require('../../src/electron/subscriptions/runtime.mts');

/** @typedef {{ id: string, amountMinor?: number }} Entry */
/** @typedef {{ updatedAt: string, subscriptions: Entry[], revisionToken?: string }} List */
/** @typedef {{ subscriptions: Entry[], subscriptionsCacheHub: string, subscriptionsOrphaned: { hubUrl: string, records: Entry[] } }} Saved */
const mine = { id: 'mine', amountMinor: 100 };
const theirs = { id: 'theirs', amountMinor: 200 };
const winner = { updatedAt: 'winner', subscriptions: [theirs] };
const empty = { updatedAt: '', subscriptions: [] };
const url = 'https://a.example';

// Exercise the real desktop lane, HTTP and embedded adapters, cache, and
// persistence boundary. Only storage, network and receiving surfaces are fakes.
/** @typedef {Parameters<typeof createDesktopSubscriptions>[0]} Host */
/** @param {string} mode @param {Saved} [saved] */
function fixture(mode, saved) {
  /** @type {Saved[]} */
  const disk = [];
  const state = { url, writes: 0, pushes: 0, failDisk: false };
  const settings = {
    hubMode: mode, subscriptions: [mine], subscriptionsCacheHub: '',
    subscriptionsOrphaned: { hubUrl: '', records: [] }, ...saved
  };
  /** @type {{read(): Promise<List>, write(list: Entry[], base: string): Promise<List>}} */
  const backend = { read: async () => empty, write: async list => ({ updatedAt: 'saved', subscriptions: list }) };
  /** @param {Entry[]} list @param {string} base */
  function write(list, base) {
    state.writes++;
    return backend.write(list, base);
  }
  /** @type {{icloudRuntimeHandle: ReturnType<Host['cloudRuntime']>}} */
  const ctx = { icloudRuntimeHandle: null };
  const api = createDesktopSubscriptions({
    getSettings: () => settings,
    refreshBusinessData() {},
    effectiveHubConfig: () => ({ url: state.url }),
    cloudRuntime: () => ctx.icloudRuntimeHandle,
    embeddedHub: () => mode === 'host' ? { getSubscriptions: () => backend.read(), setSubscriptions: write } : null,
    async fetchFromHub(/** @type {string} */ endpoint, /** @type {RequestInit} */ options) {
      if (!options.method) return Response.json(await backend.read());
      assert.equal(endpoint, url + '/api/v2/subscriptions');
      assert.equal(options.method, 'PUT');
      const body = JSON.parse(String(options.body));
      try {
        return Response.json(await write(body.subscriptions, body.baseUpdatedAt));
      } catch (error) {
        if (error instanceof Error && 'current' in error) return Response.json(error.current, { status: 409 });
        throw error;
      }
    },
    saveSettings() {
      if (state.failDisk) {
        Object.assign(settings, { subscriptions: [mine], subscriptionsCacheHub: '', subscriptionsOrphaned: { hubUrl: '', records: [] } });
        return false;
      }
      disk.push(structuredClone(settings));
      return true;
    },
    pushSettingsToRenderer() { state.pushes++; }
  });
  return {
    ctx, state, backend, settings, disk, update: api.receiveCloud,
    refresh: (seedFromLocal = true) => api.refresh({ seedFromLocal }),
    pending: () => api.snapshot().subscriptionsOrphaned,
    visible: () => api.read(),
    async notify() {
      api.maybeAdoptSharedSubscriptionRevision({ subscriptionsUpdatedAt: winner.updatedAt });
      await new Promise(resolve => setImmediate(resolve));
    }
  };
}

/** @param {unknown} current */
function conflict(current) {
  return Object.assign(new Error('stale_write'), { code: 'stale_write', current });
}

for (const mode of ['client', 'host']) {
  test(`${mode} keeps both lists in the same settings write when a competing device seeds first`, async () => {
    const desktop = fixture(mode);
    desktop.backend.write = async (list, base) => {
      assert.deepEqual(list, [mine]);
      assert.equal(base, '');
      assert.deepEqual(desktop.visible(), [mine], 'an unconfirmed empty list must never replace local records');
      throw conflict(winner);
    };
    assert.equal(await desktop.refresh(), true);
    assert.equal(desktop.state.writes, 1);
    assert.equal(desktop.disk.length, 1);
    assert.deepEqual(desktop.visible(), [theirs]);
    assert.deepEqual(desktop.pending(), [mine]);
    const restart = fixture(mode, desktop.disk[0]);
    assert.deepEqual(restart.visible(), [theirs]);
    restart.backend.read = async () => winner;
    await restart.refresh();
    assert.deepEqual(restart.pending(), [mine]);
    restart.state.url = 'https://b.example';
    assert.deepEqual(restart.pending(), []);
    assert.deepEqual(restart.visible(), []);
    await restart.refresh();
    assert.equal(restart.state.writes, 0);
    assert.deepEqual(restart.pending(), []);
    restart.state.url = url;
    restart.settings.hubMode = 'local';
    assert.deepEqual(restart.pending(), []);
  });

  test(`${mode} preserves local differences when a revision notice beats the initial read`, async () => {
    const desktop = fixture(mode);
    desktop.settings.subscriptions.push(theirs);
    desktop.backend.read = async () => ({ ...winner, subscriptions: [theirs, { ...mine, amountMinor: 99 }] });
    await desktop.notify();
    assert.equal(desktop.state.pushes, 1);
    assert.deepEqual(desktop.pending(), [mine]);
    assert.equal(await desktop.refresh(), false);
    assert.deepEqual(desktop.pending(), [mine]);
    assert.equal(desktop.disk.length, 1);
    assert.equal(desktop.state.writes, 0);
  });

  test(`${mode} only seeds an unwritten list during explicit reconciliation`, async () => {
    const desktop = fixture(mode);
    assert.equal(await desktop.refresh(false), false);
    assert.equal(desktop.state.writes, 0);
    assert.deepEqual(desktop.visible(), [mine]);
    await desktop.refresh();
    assert.equal(desktop.state.writes, 1);
    assert.deepEqual(desktop.pending(), []);
    assert.equal(desktop.settings.subscriptionsCacheHub, url);
    const deleted = fixture(mode);
    deleted.backend.read = async () => ({ updatedAt: 'deleted', subscriptions: [] });
    await deleted.refresh();
    assert.equal(deleted.state.writes, 0);
    assert.deepEqual(deleted.visible(), []);
    assert.deepEqual(deleted.pending(), [mine]);
  });

  test(`${mode} ignores a seed conflict from a Hub left during the request`, async () => {
    const desktop = fixture(mode);
    desktop.backend.write = async () => {
      desktop.state.url = 'https://b.example';
      throw conflict(winner);
    };
    assert.equal(await desktop.refresh(), false);
    assert.equal(desktop.disk.length, 0);
    assert.deepEqual(desktop.visible(), [mine]);
    assert.deepEqual(desktop.pending(), []);
  });
}

test('a failed seed or incomplete conflict keeps the owned list available for a later attempt', async () => {
  for (const error of [new Error('offline'), conflict(null), conflict({ error: 'stale_write' })]) {
    const desktop = fixture('client');
    desktop.backend.write = async () => { throw error; };
    assert.equal(await desktop.refresh(), false);
    assert.deepEqual(desktop.visible(), [mine]);
    assert.equal(desktop.settings.subscriptionsCacheHub, '');
    assert.equal(desktop.disk.length, 0);
  }
});

test('a settings rollback preserves the conflict winner and decision together in memory', async () => {
  const desktop = fixture('host');
  desktop.state.failDisk = true;
  desktop.backend.write = async () => { throw conflict(winner); };
  await desktop.refresh();
  assert.deepEqual(desktop.settings.subscriptions, [theirs]);
  assert.equal(desktop.settings.subscriptionsCacheHub, url);
  assert.deepEqual(desktop.pending(), [mine]);
  assert.equal(desktop.disk.length, 0);
});

test('iCloud stale seeding adopts only the reconciled winner and keeps the local difference', async () => {
  const desktop = fixture('icloud');
  let saved = false;
  desktop.ctx.icloudRuntimeHandle = {
    reconcile: async () => {},
    getSubscriptions: () => saved ? { ...winner, revisionToken: 'writer:1' } : null,
    saveSubscriptions: async () => { saved = true; throw conflict(null); }
  };
  assert.equal(await desktop.refresh(), true);
  assert.deepEqual(desktop.pending(), [mine]);
  assert.deepEqual(desktop.visible(), [theirs]);
  assert.equal(desktop.disk.length, 1);
});

test('iCloud distinguishes an absent winner from a deletion and ignores a replaced runtime', async () => {
  const desktop = fixture('icloud');
  desktop.ctx.icloudRuntimeHandle = {
    reconcile: async () => {},
    getSubscriptions: () => null,
    saveSubscriptions: async () => {
      desktop.ctx.icloudRuntimeHandle = null;
      return { winner, revisionToken: 'former' };
    }
  };
  assert.equal(await desktop.refresh(), false);
  assert.equal(desktop.disk.length, 0);
  const runtime = { reconcile: async () => {}, getSubscriptions: () => winner, saveSubscriptions: async () => assert.fail() };
  desktop.ctx.icloudRuntimeHandle = runtime;
  await desktop.refresh();
  assert.deepEqual(desktop.pending(), [mine]);
  desktop.ctx.icloudRuntimeHandle = { ...runtime, getSubscriptions: () => null };
  assert.equal(await desktop.refresh(), false);
  assert.deepEqual(desktop.visible(), [theirs]);
  desktop.ctx.icloudRuntimeHandle = { ...runtime, getSubscriptions: () => ({ updatedAt: 'deleted', subscriptions: [] }) };
  assert.equal(await desktop.refresh(), true);
  assert.deepEqual(desktop.visible(), []);
  assert.deepEqual(desktop.pending(), [mine]);
});

test('iCloud startup callbacks wait for reconciliation, then accept explicit clears but not missing snapshots', async () => {
  const desktop = fixture('icloud');
  const { update } = desktop;
  update(winner);
  assert.deepEqual(desktop.visible(), [mine]);
  assert.equal(desktop.disk.length, 0);
  desktop.ctx.icloudRuntimeHandle = { reconcile: async () => {}, getSubscriptions: () => winner, saveSubscriptions: async () => assert.fail() };
  await desktop.refresh();
  update(null);
  assert.deepEqual(desktop.visible(), [theirs]);
  update({ updatedAt: 'deleted', subscriptions: [], revisionToken: 'writer:2' });
  assert.deepEqual(desktop.visible(), []);
  assert.deepEqual(desktop.pending(), [mine]);
  assert.equal(desktop.state.pushes, 1);
});

test('a marked cache is never seeded or offered to a different Hub', async () => {
  const desktop = fixture('client', {
    subscriptions: [theirs], subscriptionsCacheHub: 'https://former.example',
    subscriptionsOrphaned: { hubUrl: 'https://former.example', records: [mine] }
  });
  assert.deepEqual(desktop.visible(), []);
  await desktop.refresh();
  assert.equal(desktop.state.writes, 0);
  assert.deepEqual(desktop.visible(), []);
  assert.deepEqual(desktop.pending(), []);
  desktop.state.url = 'https://former.example';
  assert.deepEqual(desktop.pending(), [mine]);
});

test('main forwards iCloud subscription clears only from the current runtime', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = main.indexOf('const runtime = createIcloudSyncRuntime(', main.indexOf('async function startIcloudCollector('));
  const end = main.indexOf('onError:', start);
  assert.ok(start >= 0 && end > start);
  const options = main.slice(start, end);
  const callback = options.slice(options.indexOf('onSubscriptions:'));
  let current = true;
  const desktop = fixture('icloud', {
    subscriptions: [theirs], subscriptionsCacheHub: 'icloud', subscriptionsOrphaned: { hubUrl: '', records: [] }
  });
  /** @type {(document: List) => void} */
  const update = vm.runInNewContext(`({ ${callback} }).onSubscriptions`, {
    icloudRequestIsCurrent: () => current, desktopSubscriptions: { receiveCloud: desktop.update }
  });
  update({ updatedAt: 'deleted', revisionToken: 'v2', subscriptions: [] });
  assert.deepEqual(desktop.visible(), []);
  current = false;
  update(winner);
  assert.deepEqual(desktop.visible(), []);
  assert.equal(desktop.state.pushes, 1);
});
