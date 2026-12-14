// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopSubscriptions } = require('../../src/electron/subscriptions/runtime.mts');
const { createSubscriptionHub } = require('../../src/electron/subscriptions/hub.mts');
const uploadedIcon = require('../fixtures/subscriptionIcon');

/** @typedef {Parameters<typeof createDesktopSubscriptions>[0]} Host */
const hub = 'https://a.example';
const other = 'https://b.example';
const shared = { updatedAt: 'v1', subscriptions: [{ id: 'shared' }] };
const local = { id: 'mine', provider: 'codex', amountMinor: 100, currency: 'USD', startDate: '2026-01-01', updatedAt: '2026-01-02T00:00:00.000Z' };

function fixture() {
  const state = {
    url: hub, saves: 0, publications: 0, pushes: 0,
    settings: /** @type {ReturnType<Host['getSettings']>} */ ({
      hubMode: 'client', subscriptions: shared.subscriptions, subscriptionsCacheHub: hub,
      subscriptionsOrphaned: { hubUrl: hub, records: [local] }
    }),
    fetch: /** @type {Host['fetchFromHub']} */ (async () => Response.json(shared)),
    save: () => true
  };
  const api = createDesktopSubscriptions({
    effectiveHubConfig: () => ({ url: state.url }), getSettings: () => state.settings,
    embeddedHub: () => null, cloudRuntime: () => null,
    fetchFromHub: (url, init) => state.fetch(url, init),
    saveSettings() { state.saves++; return state.save(); },
    refreshBusinessData() { state.publications++; },
    pushSettingsToRenderer() { state.pushes++; }
  });
  return { api, state };
}

test('the desktop snapshot binds visible records, version and pending decisions to one Hub', async () => {
  const { api, state } = fixture();
  state.url += '/';
  assert.equal(api.snapshot().hub, hub);
  assert.deepEqual(api.read(), shared.subscriptions);
  await api.refresh();
  state.url = other;
  state.fetch = async () => { throw new Error('offline'); };
  assert.deepEqual(api.snapshot(), {
    hub: other, subscriptions: [], subscriptionsShared: true, subscriptionsUpdatedAt: '', subscriptionsOrphaned: []
  });
  assert.equal(await api.refresh(), false);
  assert.deepEqual(api.read(), []);
  state.settings.subscriptionsCacheHub = '';
  state.settings.subscriptions = [local];
  assert.deepEqual(api.read(), [local]);
  state.settings.hubMode = 'local';
  state.url = '';
  assert.equal(api.snapshot().subscriptionsShared, false);
  assert.equal(api.currentHubIdentity(), '');
  assert.deepEqual(api.snapshot().subscriptionsOrphaned, []);
  state.settings.hubMode = 'host';
  assert.equal(api.snapshot().subscriptionsShared, true);
  state.settings.hubMode = 'icloud';
  assert.equal(api.snapshot().hub, 'icloud');
});

test('ordinary settings saves preserve the stored list and legacy notices even when hidden', () => {
  const { api, state } = fixture();
  state.settings.subscriptions = [local];
  state.settings.subscriptionsOrphaned = [local];
  state.url = other;
  assert.deepEqual(api.read(), []);
  const disk = api.forPersistence();
  assert.equal(disk.subscriptions[0].id, local.id);
  assert.equal(disk.subscriptionsCacheHub, hub);
  assert.deepEqual(disk.subscriptionsOrphaned, { hubUrl: '', records: disk.subscriptions });
  assert.deepEqual(api.snapshot().subscriptionsOrphaned, []);
});

test('a repeated revision skips both storage and plugin invalidation, including after settings rollback', async () => {
  const { api, state } = fixture();
  state.save = () => {
    state.settings = { ...state.settings, subscriptions: [], subscriptionsCacheHub: other, subscriptionsOrphaned: [] };
    return false;
  };
  assert.equal(await api.refresh(), true);
  assert.deepEqual(state.settings.subscriptions, shared.subscriptions);
  assert.equal(state.settings.subscriptionsCacheHub, hub);
  assert.deepEqual(api.snapshot().subscriptionsOrphaned, [local]);
  assert.equal(await api.refresh(), false);
  assert.deepEqual([state.saves, state.publications, state.pushes], [1, 1, 0]);
  state.fetch = async () => Response.json({ updatedAt: 'v2', subscriptions: [] });
  assert.equal(await api.refresh(), true);
  assert.deepEqual(api.read(), []);
  assert.equal(state.publications, 2);
});

test('an incomplete read, write or conflict cannot replace the list or confirm adoption', async () => {
  const { api, state } = fixture();
  await api.refresh();
  const before = api.snapshot();
  for (const body of [{ updatedAt: 'v2' }, { subscriptions: [] }, { updatedAt: '', subscriptions: [local] },
    { updatedAt: 'v2', subscriptions: [null] }, { updatedAt: 'v2', subscriptions: [{}] }, null]) {
    state.fetch = async () => Response.json(body);
    assert.equal(await api.refresh(), false);
    await assert.rejects(api.editor.decide(hub, 'adopt'), { code: 'write_failed' });
    state.fetch = async () => Response.json(body, { status: 409 });
    await assert.rejects(api.editor.decide(hub, 'adopt'), { code: 'stale_write', refreshed: false });
    assert.deepEqual(api.snapshot(), before);
  }
  assert.deepEqual([state.saves, state.publications, state.pushes], [1, 1, 0]);
});

test('desktop transport bounds both requests and never downgrades an icon-bearing write', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const list = [{ ...local, customIcon: uploadedIcon }];
  let status = 404;
  const api = createSubscriptionHub({
    embeddedHub: () => null, effectiveHubConfig: () => ({ url: hub + '/', secret: 'fixture' }),
    async fetchFromHub(url, init) {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture');
      assert.ok(init.signal instanceof AbortSignal);
      if (!init.method) {
        assert.equal(url, hub + '/api/subscriptions');
        return Response.json(shared);
      }
      assert.equal(url, hub + '/api/v2/subscriptions');
      assert.equal(init.method, 'PUT');
      assert.deepEqual(JSON.parse(String(init.body)), { subscriptions: list, baseUpdatedAt: 'v1' });
      return Response.json({ updatedAt: 'v2', subscriptions: list }, { status });
    }
  });
  await api.read();
  await assert.rejects(api.write(list, 'v1'), { code: 'hub_outdated' });
  status = 200;
  assert.deepEqual((await api.write(list, 'v1')).subscriptions, list);
  assert.deepEqual(timeout.mock.calls.map(call => call.arguments[0]), [15000, 15000, 15000]);
});

test('a timed-out request releases the lane for the next operation', async t => {
  const { api, state } = fixture();
  const controller = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => controller.signal);
  state.fetch = async (_url, init) => {
    state.fetch = async () => Response.json(shared);
    controller.abort(new Error('timeout'));
    init.signal?.throwIfAborted();
    return assert.fail();
  };
  assert.deepEqual(await Promise.all([api.refresh(), api.refresh()]), [false, true]);
  assert.deepEqual(api.read(), shared.subscriptions);
});

test('the same Hub serializes reads, edits and revision bursts without rebasing the next edit', async () => {
  const { api, state } = fixture();
  await api.refresh();
  const calls = /** @type {string[]} */ ([]);
  let version = 'v1';
  state.fetch = async (_url, init) => {
    calls.push((init.method || 'GET') + ':' + version);
    await new Promise(resolve => setImmediate(resolve));
    if (init.method) version += 'x';
    return Response.json({ updatedAt: version, subscriptions: [{ id: version }] });
  };
  const save = () => api.editor.save([], { hub, updatedAt: api.snapshot().subscriptionsUpdatedAt });
  await Promise.all([save(), api.refresh()]);
  assert.deepEqual(calls.splice(0), ['PUT:v1', 'GET:v1x']);
  await Promise.all([api.refresh(), save()]);
  assert.deepEqual(calls.splice(0), ['GET:v1x', 'PUT:v1x']);
  await Promise.all([save(), assert.rejects(save(), { code: 'stale_write' })]);
  assert.deepEqual(calls.splice(0), ['PUT:v1xx']);
  for (const stamp of ['v2', 'v3', 'v4', 'v5']) api.maybeAdoptSharedSubscriptionRevision({ subscriptionsUpdatedAt: stamp });
  version = 'v5';
  await assert.rejects(save(), { code: 'stale_write' });
  assert.deepEqual(calls, ['GET:v5']);
  assert.equal(state.pushes, 1);
  assert.deepEqual(api.read(), [{ id: version }]);
});

test('queued writes stay on their Hub and cannot borrow another Hub’s revision after switching back', async () => {
  const { api, state } = fixture();
  await api.refresh();
  const queued = api.editor.save([], { hub, updatedAt: 'v1' });
  state.url = other;
  await assert.rejects(queued, { code: 'hub_changed' });
  state.fetch = async () => Response.json({ updatedAt: 'b-v2', subscriptions: [] });
  await api.refresh();
  state.url = hub;
  state.fetch = async () => assert.fail('wrong Hub or revision');
  await assert.rejects(api.editor.save([], { hub, updatedAt: 'b-v2' }), { code: 'stale_write' });
  assert.equal(api.snapshot().subscriptionsUpdatedAt, '');
});

for (const mode of ['host', 'client']) {
  test(`${mode} keeps the last disk cache on an unwritten Hub but persists an explicit deletion`, async () => {
    const { state } = fixture();
    state.settings.hubMode = mode;
    state.settings.subscriptions = [local];
    let reply = { updatedAt: '', subscriptions: [] };
    const open = () => createDesktopSubscriptions({
      getSettings: () => state.settings, effectiveHubConfig: () => ({ url: hub }),
      saveSettings() { state.saves++; return true; },
      embeddedHub: () => mode === 'host' ? { getSubscriptions: () => reply, setSubscriptions: () => assert.fail() } : null,
      fetchFromHub: async () => Response.json(reply), cloudRuntime: () => null,
      pushSettingsToRenderer: () => assert.fail(), refreshBusinessData() { state.publications++; }
    });
    const api = open();
    assert.deepEqual(api.read(), [local]);
    await api.refresh({ seedFromLocal: true });
    assert.deepEqual(api.read(), [], 'online view follows the selected Hub');
    assert.equal(api.forPersistence().subscriptions[0]?.id, local.id, 'ordinary saves retain the offline list');
    assert.equal(state.saves, 0);
    assert.equal(await api.refresh(), false);
    assert.equal(state.publications, 1);
    assert.deepEqual(open().read(), [local], 'offline startup can still use the saved copy');
    reply = { updatedAt: 'deleted', subscriptions: [] };
    assert.equal(await api.refresh(), true);
    assert.deepEqual(api.forPersistence().subscriptions, []);
    assert.deepEqual(open().read(), [], 'offline startup respects confirmed deletions');
    assert.equal(state.saves, 1);
  });
}
