// @ts-check
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { registerSubscriptionIpc } = require('../../src/electron/subscriptions/editor.mts');
const { createDesktopSubscriptions } = require('../../src/electron/subscriptions/runtime.mts');
const subscriptionDisplay = require('../../src/shared/subscriptionDisplay');
/** @typedef {Parameters<typeof createDesktopSubscriptions>[0]} Host */
const [mine] = subscriptionDisplay.normalizeSubscriptions([{
  id: 'mine', provider: 'codex', kind: 'recurring', startDate: '2026-01-01',
  amountMinor: 2000, currency: 'USD', updatedAt: '2026-01-02T00:00:00.000Z'
}]);

/**
 * @typedef {{ save: [list: unknown[], base: { hub: string, updatedAt?: string }],
 *   adoptOrphans: [hub: string], discardOrphans: [hub: string] }} Commands
 * @typedef {`subscriptions:${keyof Commands}`} Channel
 * @typedef {{ hub: string, version: string, subscriptions: {id: string}[], pending: {id: string}[] }} Snapshot
 * @typedef {Parameters<typeof registerSubscriptionIpc>[1]} EditorHost
 */

const decisions = /** @type {const} */ (['adoptOrphans', 'discardOrphans']);

async function fixture(mode = 'client') {
  const hub = mode === 'local' ? '' : mode === 'icloud' ? 'icloud' : 'https://a.example';
  /** @typedef {(event: { sender: ReturnType<typeof receiver>['webContents'] }, ...args: Commands[keyof Commands]) => Promise<Snapshot>} Handler */
  /** @type {Map<Channel, Handler>} */
  const handlers = new Map();
  /** @type {object[]} */
  const dock = [];
  function receiver() {
    /** @type {object[]} */
    const messages = [];
    return { messages, isDestroyed: () => false, webContents: {
      send(/** @type {string} */ channel, /** @type {object} */ data) {
        assert.equal(channel, 'settings:push');
        messages.push(data);
      }
    } };
  }
  /** @satisfies {ReturnType<EditorHost['windows']>} */
  const [widget, dashboard] = [receiver(), receiver()];
  const first = { updatedAt: 'v1', subscriptions: [] };
  const ctx = {
    settings: { hubMode: mode, subscriptions: /** @type {{id: string}[]} */ ([]), subscriptionsCacheHub: hub,
      subscriptionsOrphaned: { hubUrl: hub, records: /** @type {{id: string}[]} */ ([mine]) } },
    hub, reads: 0, writes: 0, saveSettings() { ctx.writes++; return true; },
    icloudRuntimeHandle: /** @type {ReturnType<Host['cloudRuntime']>} */ (null),
    embedded: /** @type {ReturnType<Host['embeddedHub']>} */ (null),
    fetchFromHub: /** @type {Host['fetchFromHub']} */ (async () => Response.json(first))
  };
  const api = createDesktopSubscriptions({
    getSettings: () => ctx.settings, saveSettings: () => ctx.saveSettings(),
    effectiveHubConfig: () => ({ url: ctx.hub }), embeddedHub: () => ctx.embedded,
    cloudRuntime: () => ctx.icloudRuntimeHandle,
    fetchFromHub: (url, options) => ctx.fetchFromHub(url, options),
    pushSettingsToRenderer: () => assert.fail('unexpected broadcast'), refreshBusinessData() {}
  });
  if (mode === 'host') ctx.embedded = { getSubscriptions: () => first, setSubscriptions: () => assert.fail() };
  if (mode !== 'local' && mode !== 'icloud') await api.refresh();
  ctx.writes = 0;
  /** @type {Pick<import('electron').IpcMain, 'handle'>} */
  const ipc = {
    handle(key, listener) {
      handlers.set(/** @type {Channel} */ (key), /** @type {Handler} */ (listener));
    }
  };
  registerSubscriptionIpc(ipc, {
    editor: api.editor, currentHubIdentity: api.currentHubIdentity,
    windows: () => [widget, dashboard],
    syncDockSurfaces: data => dock.push(data),
    /** @returns {Snapshot} */
    settingsForRenderer() {
      ctx.reads++;
      const view = api.snapshot();
      return { hub: view.hub, version: view.subscriptionsUpdatedAt, subscriptions: view.subscriptions, pending: view.subscriptionsOrphaned };
    }
  });
  /**
   * @template {keyof Commands} A
   * @param {A} action
   * @param {Commands[A]} args
   */
  function invoke(action, args, sender = widget) {
    const handler = handlers.get(`subscriptions:${action}`);
    assert.ok(handler, 'missing subscription handler for ' + action);
    return handler({ sender: sender.webContents }, ...args);
  }
  return { ctx: Object.assign(ctx, { api }), dock, widget, dashboard, invoke, hub };
}

test('local edits check the editor origin and revision, and publish only committed settings', async () => {
  const { ctx, invoke, widget, dashboard, dock } = await fixture('local');
  await assert.rejects(invoke('save', [[mine], { hub: 'https://left.example' }]), /hub_changed/);
  assert.equal(ctx.writes, 0);
  ctx.settings.subscriptionsCacheHub = 'former';
  const next = await invoke('save', [[mine], { hub: '' }]);
  assert.equal(ctx.settings.subscriptionsCacheHub, '');
  assert.equal(next.version, 'local:1');
  assert.equal(next.subscriptions[0].id, 'mine');
  assert.equal(ctx.reads, 1);
  assert.equal(dock[0], next);
  assert.equal(dashboard.messages[0], next);
  assert.equal(widget.messages.length, 0);
  await assert.rejects(invoke('save', [[], { hub: '' }], dashboard), /stale_write/);
  assert.equal(ctx.settings.subscriptions[0].id, 'mine');
  ctx.saveSettings = () => false;
  await assert.rejects(invoke('save', [[], { hub: '', updatedAt: next.version }]), /write_failed/);
  assert.equal(ctx.api.snapshot().subscriptionsUpdatedAt, 'local:1');
  assert.equal(dock.length, 1);
  ctx.saveSettings = () => true;
  const edited = await invoke('save', [[], { hub: '', updatedAt: next.version }], dashboard);
  assert.equal(edited.version, 'local:2');
  assert.equal(widget.messages[0], edited);
  assert.equal(dashboard.messages.length, 1);
});

for (const action of ['save', 'adoptOrphans']) {
  for (const mode of ['host', 'client']) {
    test(`${mode} conflict during ${action} delivers the winner to the dock and peer exactly once`, async () => {
      const { ctx, invoke, hub, widget, dashboard, dock } = await fixture(mode);
      const current = { updatedAt: 'winner', subscriptions: [{ id: 'theirs' }] };
      ctx.fetchFromHub = async () => ({ ok: false, status: 409, json: async () => current });
      ctx.embedded = { getSubscriptions: () => current, setSubscriptions: async () => { throw Object.assign(new Error(), { code: 'stale_write', current }); } };
      const submit = () => action === 'save' ? invoke('save', [[mine], { hub, updatedAt: 'v1' }]) : invoke('adoptOrphans', [hub]);
      await assert.rejects(submit(), /stale_write/);
      assert.equal(ctx.reads, 1);
      assert.equal(dock.length, 1);
      assert.equal(dashboard.messages[0], dock[0]);
      assert.equal(widget.messages.length, 0);
      assert.deepEqual(dock, [{ hub, version: 'winner', subscriptions: current.subscriptions, pending: [mine] }]);
      await assert.rejects(submit(), /stale_write/);
      assert.equal(dock.length, 1, 'a stale form or identical winner does not trigger another delivery');
    });
  }
  test(`late 409 during ${action} reports the Hub switch without publishing the old winner`, async () => {
    const { ctx, hub, invoke, dock, widget, dashboard } = await fixture();
    ctx.fetchFromHub = async () => ({
      ok: false, status: 409,
      json: async () => {
        ctx.hub = 'https://b.example';
        ctx.settings.subscriptionsOrphaned = { hubUrl: ctx.hub, records: [{ id: 'next' }] };
        return { updatedAt: 'a-v2', subscriptions: [{ id: 'theirs' }] };
      }
    });
    const result = action === 'save' ? invoke('save', [[mine], { hub, updatedAt: 'v1' }]) : invoke('adoptOrphans', [hub]);
    await assert.rejects(result, { message: 'hub_changed' });
    assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [{ id: 'next' }]);
    assert.equal(ctx.api.snapshot().subscriptionsUpdatedAt, '');
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length + widget.messages.length + dashboard.messages.length, 0);
  });
  test(`iCloud ${action} ignores the result of a replaced runtime`, async () => {
    const { ctx, hub, invoke, dock } = await fixture('icloud');
    ctx.icloudRuntimeHandle = {
      reconcile: async () => {}, getSubscriptions: () => null,
      saveSubscriptions: async () => {
        ctx.icloudRuntimeHandle = null;
        return { winner: { updatedAt: 'late', subscriptions: [mine] } };
      }
    };
    await assert.rejects(action === 'save' ? invoke('save', [[mine], { hub }]) : invoke('adoptOrphans', [hub]), /hub_changed/);
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length, 0);
    assert.equal(ctx.api.snapshot().subscriptionsUpdatedAt, '');
    assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [mine]);
  });
}

test('adoption merges at the front of the queue, replacing same-id records and preserving intervening additions', async () => {
  const { ctx, hub, invoke, dock, widget } = await fixture();
  ctx.fetchFromHub = async (url, init) => {
    if (!init.method) return Response.json({ updatedAt: 'v2', subscriptions: [{ ...mine, amountMinor: 42 }, { id: 'new' }] });
    const body = JSON.parse(String(init.body));
    assert.equal(body.baseUpdatedAt, 'v2');
    assert.equal(url, hub + '/api/v2/subscriptions');
    assert.deepEqual(body.subscriptions, [mine, { id: 'new' }]);
    return { ok: true, status: 200, json: async () => ({ updatedAt: 'v3', subscriptions: body.subscriptions }) };
  };
  const [, next] = await Promise.all([ctx.api.refresh(), invoke('adoptOrphans', [hub])]);
  assert.equal(next.version, 'v3');
  assert.equal(next.pending.length, 0);
  assert.equal(dock[0], next);
  assert.equal(widget.messages.length, 0);
});

test('late adoption success cannot clear records on a different Hub or a replacement decision on the same Hub', async () => {
  for (const switched of [true, false]) {
    const { ctx, hub, invoke, dock } = await fixture();
    ctx.fetchFromHub = async () => {
      if (switched) ctx.hub = 'https://b.example';
      ctx.settings.subscriptionsOrphaned = { hubUrl: ctx.hub, records: [{ id: 'next' }] };
      return { ok: true, status: 200, json: async () => ({ updatedAt: 'late', subscriptions: [mine] }) };
    };
    await assert.rejects(invoke('adoptOrphans', [hub]), switched ? /hub_changed/ : /stale_write/);
    assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [{ id: 'next' }]);
    if (switched) {
      assert.equal(ctx.writes, 0);
      assert.equal(dock.length, 0);
    }
  }
});

test('orphan decisions are bound to the displayed Hub and discard sends the committed snapshot only to the peer', async () => {
  const { ctx, hub, invoke, dock, dashboard, widget } = await fixture();
  for (const action of decisions) {
    await assert.rejects(invoke(action, ['former']), /hub_changed/);
  }
  assert.equal(ctx.writes, 0);
  const next = await invoke('discardOrphans', [hub], dashboard);
  assert.equal(next.pending.length, 0);
  assert.equal(dock[0], next);
  assert.equal(widget.messages[0], next);
  assert.equal(dashboard.messages.length, 0);
});

test('iCloud adoption clears records only when the complete winning list confirms them', async () => {
  for (const [winner, errors, code] of /** @type {[(typeof mine)[] | null, object[], string][]} */ ([
    [null, [], 'icloud_adoption_unconfirmed'], [[], [], 'stale_write'],
    [[{ ...mine, amountMinor: 3000 }], [], 'stale_write'], [[mine], [{}], 'icloud_adoption_unconfirmed'],
    [[mine], [], '']
  ])) {
    const { hub, ctx, invoke } = await fixture('icloud');
    ctx.icloudRuntimeHandle = {
      reconcile: async () => {}, getSubscriptions: () => ({ subscriptions: [], revisionToken: 'v1' }),
      saveSubscriptions: async (/** @type {unknown} */ records, /** @type {string} */ version) => {
        assert.deepEqual(records, [mine]);
        assert.equal(version, 'v1');
        return { winner: winner && { updatedAt: 'now', subscriptions: winner }, revisionToken: 'v2', errors };
      }
    };
    const action = invoke('adoptOrphans', [hub]);
    if (code) await assert.rejects(action, new RegExp(code));
    else assert.equal((await action).version, 'v2');
    assert.equal(ctx.api.snapshot().subscriptionsOrphaned.length, code ? 1 : 0);
  }
});

test('failed cleanup keeps the pending notice and publishes only a confirmed remote change', async () => {
  for (const action of decisions) {
    const { ctx, hub, invoke, dashboard, dock } = await fixture();
    ctx.fetchFromHub = async () => ({ ok: true, status: 200, json: async () => ({ updatedAt: 'v2', subscriptions: [mine] }) });
    ctx.saveSettings = () => false;
    await assert.rejects(invoke(action, [hub]), /write_failed/);
    assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [mine]);
    assert.equal(dock.length, action === 'adoptOrphans' ? 1 : 0);
    assert.deepEqual(dashboard.messages, dock);
  }
});

test('unreachable Hub leaves the editor, peer and dock on the held snapshot', async () => {
  const { ctx, hub, invoke, dashboard, dock } = await fixture();
  ctx.fetchFromHub = async () => { throw new Error('unavailable'); };
  await assert.rejects(invoke('adoptOrphans', [hub]), /hub_unreachable/);
  assert.equal(ctx.writes, 0);
  assert.equal(dashboard.messages.length, 0);
  assert.equal(dock.length, 0);
  assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [mine]);
});

test('queued decisions cannot adopt or discard a replacement set on the same Hub', async () => {
  for (const action of decisions) {
    const { ctx, hub, invoke, dock } = await fixture();
    ctx.fetchFromHub = async () => {
      ctx.settings.subscriptionsOrphaned.records = [{ id: 'replacement' }];
      return Response.json({ updatedAt: 'v1', subscriptions: [] });
    };
    const ahead = ctx.api.refresh();
    const queued = invoke(action, [hub]);
    await ahead;
    await assert.rejects(queued, /stale_write/);
    assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [{ id: 'replacement' }]);
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length, 0);
  }
});

test('a malformed embedded read cannot displace a confirmed list', async () => {
  const { ctx } = await fixture('host');
  const before = ctx.api.snapshot();
  ctx.embedded = { getSubscriptions: () => ({ updatedAt: 'broken' }), setSubscriptions: () => assert.fail() };
  assert.equal(await ctx.api.refresh(), false);
  assert.deepEqual(ctx.api.snapshot(), before);
  assert.equal(ctx.writes, 0);
});

for (const mode of ['host', 'client']) {
  test(`${mode} confirms every adopted record before clearing the notice`, async () => {
    for (const changed of [false, true]) {
      const { ctx, invoke, hub, dock, widget, dashboard } = await fixture(mode);
      const second = { ...mine, id: 'second' };
      ctx.settings.subscriptionsOrphaned.records.push(second);
      const winner = { updatedAt: 'v2', subscriptions: changed ? [mine, { ...second, note: 'changed' }] : [mine] };
      ctx.embedded = { getSubscriptions: () => assert.fail(), setSubscriptions: () => winner };
      ctx.fetchFromHub = async () => Response.json(winner);
      await assert.rejects(invoke('adoptOrphans', [hub]), /stale_write/);
      assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [mine, second]);
      assert.deepEqual(ctx.api.read(), winner.subscriptions);
      assert.equal(dock.length, 1);
      assert.deepEqual(dashboard.messages, dock);
      assert.equal(widget.messages.length, 0);

      const confirmed = { updatedAt: 'v3', subscriptions: [second, mine] };
      ctx.embedded = { getSubscriptions: () => assert.fail(), setSubscriptions: () => confirmed };
      ctx.fetchFromHub = async () => Response.json(confirmed);
      const retry = await invoke('adoptOrphans', [hub]);
      assert.deepEqual(retry.pending, []);
      assert.deepEqual(retry.subscriptions, confirmed.subscriptions);
    }
  });
}

test('Hub adoption accepts canonical records and refuses records that cannot be stored', async () => {
  const { ctx, invoke, hub } = await fixture();
  ctx.settings.subscriptionsOrphaned.records = [{ id: 'incomplete' }];
  ctx.fetchFromHub = async () => assert.fail('must not overwrite a shared record with an invalid one');
  await assert.rejects(invoke('adoptOrphans', [hub]), /write_failed/);
  assert.equal(ctx.api.snapshot().subscriptionsOrphaned.length, 1);
  const legacy = { id: 'legacy', provider: 'codex', amountMinor: 2000, currency: 'USD', startDate: '2026-01-01' };
  const unsupported = { ...legacy, currency: 'XYZ' };
  ctx.settings.subscriptionsOrphaned.records = [unsupported];
  await assert.rejects(invoke('adoptOrphans', [hub]), /hub_rejected/);
  assert.deepEqual(ctx.api.snapshot().subscriptionsOrphaned, [unsupported]);
  ctx.settings.subscriptionsOrphaned.records = [legacy];
  ctx.fetchFromHub = async (_, options) => {
    const subscriptions = subscriptionDisplay.normalizeSubscriptions(JSON.parse(String(options.body)).subscriptions);
    return Response.json({ updatedAt: 'saved', subscriptions });
  };
  const saved = await invoke('adoptOrphans', [hub]);
  assert.equal(saved.pending.length, 0);
  assert.equal(saved.subscriptions[0].id, 'legacy');
});
