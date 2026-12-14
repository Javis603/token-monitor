// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { registerSubscriptionIpc } = require('../../src/electron/subscriptions/editor.mts');
const { createSubscriptionOperations } = require('../../src/electron/subscriptions/operations.mts');
const subscriptionDisplay = require('../../src/shared/subscriptionDisplay');
const { normalizeCurrency } = require('../../src/shared/currency');

// Run the real main-process registration and persistence callbacks without
// starting Electron. Only the transport, disk and receiving surfaces are fakes.
const main = fs.readFileSync(require.resolve('../../src/electron/main'), 'utf8');
const registration = main.slice(main.indexOf('  registerSubscriptionIpc('), main.indexOf("  ipcMain.handle('sessionUsageArchive:clear'"));
const helpers = [
  'subscriptionsAreShared', 'subscriptionsDocumentFor', 'subscriptionDocumentVersion',
  'currentHubIdentity', 'subscriptionOpIsCurrent', 'cacheSharedSubscriptions', 'persistSubscriptionState',
  'orphanedSubscriptions', 'pendingOrphanedSubscriptions', 'clearOrphanedSubscriptions',
  'staleSubscriptionWriteError', 'writeSharedSubscriptionsNow', 'saveLocalSubscriptions'
].map(name => {
  const match = main.match(new RegExp('^(?:async )?function ' + name + '\\([^]*?\\n\\}', 'm'));
  assert.ok(match, name);
  return match[0];
}).join('\n');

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

function fixture(mode = 'client') {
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
  /** @satisfies {Pick<EditorHost, 'syncDockSurfaces' | 'settingsForRenderer'>} */
  const delivery = {
    syncDockSurfaces: data => dock.push(data),
    /** @returns {Snapshot} */
    settingsForRenderer() {
      ctx.reads++;
      return { hub: ctx.currentHubIdentity(), version: ctx.subscriptionDocumentVersion(ctx.hubSubscriptions),
        subscriptions: ctx.settings.subscriptions, pending: ctx.pendingOrphanedSubscriptions() };
    }
  };
  const ctx = vm.createContext({
    settings: { hubMode: mode, subscriptions: [], subscriptionsCacheHub: hub, subscriptionsOrphaned: { hubUrl: hub, records: [mine] } },
    hub, hubSubscriptions: { updatedAt: 'v1', subscriptions: [] }, hubSubscriptionsHub: hub,
    localSubscriptionsVersion: '', localSubscriptionsSeq: 0, pluginRuntime: null,
    embeddedHub: null, icloudRuntimeHandle: null, subscriptionDisplay, normalizeCurrency, AbortSignal,
    ipcMain: { handle: (/** @type {Channel} */ key, /** @type {Handler} */ fn) => handlers.set(key, fn) },
    registerSubscriptionIpc, mainWindow: widget, dashboardWindow: dashboard,
    ...delivery,
    effectiveHubConfig: () => ({ url: ctx.hub }),
    subscriptionsEndpoint: () => ({ v2Url: ctx.hub + '/api/v2/subscriptions', headers: {} }),
    reads: 0, writes: 0, saveSettings() { ctx.writes++; return true; }
  });
  vm.runInContext(helpers, ctx);
  Object.assign(ctx, createSubscriptionOperations({
    currentHubIdentity: ctx.currentHubIdentity,
    subscriptionsAreShared: ctx.subscriptionsAreShared,
    subscriptionsDocumentFor: ctx.subscriptionsDocumentFor,
    refreshSharedSubscriptionsNow: async () => false,
    pushSettingsToRenderer: () => assert.fail('unexpected broadcast')
  }));
  vm.runInContext(registration, ctx);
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
  return { ctx, dock, widget, dashboard, invoke, hub };
}

test('local edits check the editor origin and revision, and publish only committed settings', async () => {
  const { ctx, invoke, widget, dashboard, dock } = fixture('local');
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
  assert.equal(ctx.localSubscriptionsVersion, 'local:1');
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
      const { ctx, invoke, hub, widget, dashboard, dock } = fixture(mode);
      const current = { updatedAt: 'winner', subscriptions: [{ id: 'theirs' }] };
      ctx.fetchFromHub = async () => ({ status: 409, json: async () => current });
      ctx.embeddedHub = { hub: { setSubscriptions: async () => { throw Object.assign(new Error(), { code: 'stale_write', current }); } } };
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
    const { ctx, hub, invoke, dock, widget, dashboard } = fixture();
    ctx.fetchFromHub = async () => ({
      status: 409,
      json: async () => {
        ctx.hub = 'https://b.example';
        ctx.settings.subscriptionsOrphaned = { hubUrl: ctx.hub, records: [{ id: 'next' }] };
        return { updatedAt: 'a-v2', subscriptions: [{ id: 'theirs' }] };
      }
    });
    const result = action === 'save' ? invoke('save', [[mine], { hub, updatedAt: 'v1' }]) : invoke('adoptOrphans', [hub]);
    await assert.rejects(result, { message: 'hub_changed' });
    assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [{ id: 'next' }]);
    assert.equal(ctx.hubSubscriptions.updatedAt, 'v1');
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length + widget.messages.length + dashboard.messages.length, 0);
  });
  test(`iCloud ${action} ignores the result of a replaced runtime`, async () => {
    const { ctx, hub, invoke, dock } = fixture('icloud');
    ctx.icloudRuntimeHandle = {
      getSubscriptions: () => null,
      saveSubscriptions: async () => {
        ctx.icloudRuntimeHandle = {};
        return { winner: { updatedAt: 'late', subscriptions: [mine] } };
      }
    };
    await assert.rejects(action === 'save' ? invoke('save', [[mine], { hub }]) : invoke('adoptOrphans', [hub]), /hub_changed/);
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length, 0);
    assert.equal(ctx.hubSubscriptions.updatedAt, 'v1');
    assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [mine]);
  });
}

test('adoption merges at the front of the queue, replacing same-id records and preserving intervening additions', async () => {
  const { ctx, hub, invoke, dock, widget } = fixture();
  const queued = ctx.queueSubscriptionOp(() => {
    ctx.hubSubscriptions = { updatedAt: 'v2', subscriptions: [{ ...mine, amountMinor: 42 }, { id: 'new' }] };
  });
  ctx.fetchFromHub = async (/** @type {string} */ url, /** @type {{body:string}} */ init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.baseUpdatedAt, 'v2');
    assert.equal(url, hub + '/api/v2/subscriptions');
    assert.deepEqual(body.subscriptions, [mine, { id: 'new' }]);
    return { ok: true, json: async () => ({ updatedAt: 'v3', subscriptions: body.subscriptions }) };
  };
  const [, next] = await Promise.all([queued, invoke('adoptOrphans', [hub])]);
  assert.equal(next.version, 'v3');
  assert.equal(next.pending.length, 0);
  assert.equal(dock[0], next);
  assert.equal(widget.messages.length, 0);
});

test('late adoption success cannot clear records on a different Hub or a replacement decision on the same Hub', async () => {
  for (const switched of [true, false]) {
    const { ctx, hub, invoke, dock } = fixture();
    ctx.fetchFromHub = async () => {
      if (switched) ctx.hub = 'https://b.example';
      ctx.settings.subscriptionsOrphaned = { hubUrl: ctx.hub, records: [{ id: 'next' }] };
      return { ok: true, json: async () => ({ updatedAt: 'late', subscriptions: [mine] }) };
    };
    await assert.rejects(invoke('adoptOrphans', [hub]), switched ? /hub_changed/ : /stale_write/);
    assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [{ id: 'next' }]);
    if (switched) {
      assert.equal(ctx.writes, 0);
      assert.equal(dock.length, 0);
    }
  }
});

test('orphan decisions are bound to the displayed Hub and discard sends the committed snapshot only to the peer', async () => {
  const { ctx, hub, invoke, dock, dashboard, widget } = fixture();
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
  for (const [winner, errors, code] of /** @type {[object[] | null, object[], string][]} */ ([
    [null, [], 'icloud_adoption_unconfirmed'], [[], [], 'stale_write'],
    [[{ ...mine, amountMinor: 3000 }], [], 'stale_write'], [[mine], [{}], 'icloud_adoption_unconfirmed'],
    [[mine], [], '']
  ])) {
    const { hub, ctx, invoke } = fixture('icloud');
    ctx.icloudRuntimeHandle = {
      getSubscriptions: () => ({ subscriptions: [], revisionToken: 'v1' }),
      saveSubscriptions: async (/** @type {unknown} */ records, /** @type {string} */ version) => {
        assert.deepEqual(records, [mine]);
        assert.equal(version, 'v1');
        return { winner: winner && { updatedAt: 'now', subscriptions: winner }, revisionToken: 'v2', errors };
      }
    };
    const action = invoke('adoptOrphans', [hub]);
    if (code) await assert.rejects(action, new RegExp(code));
    else assert.equal((await action).version, 'v2');
    assert.equal(ctx.pendingOrphanedSubscriptions().length, code ? 1 : 0);
  }
});

test('failed cleanup keeps the pending notice and publishes only a confirmed remote change', async () => {
  for (const action of decisions) {
    const { ctx, hub, invoke, dashboard, dock } = fixture();
    ctx.fetchFromHub = async () => ({ ok: true, json: async () => ({ updatedAt: 'v2', subscriptions: [mine] }) });
    ctx.saveSettings = () => false;
    await assert.rejects(invoke(action, [hub]), /write_failed/);
    assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [mine]);
    assert.equal(dock.length, action === 'adoptOrphans' ? 1 : 0);
    assert.deepEqual(dashboard.messages, dock);
  }
});

test('unreachable Hub leaves the editor, peer and dock on the held snapshot', async () => {
  const { ctx, hub, invoke, dashboard, dock } = fixture();
  ctx.fetchFromHub = async () => { throw new Error('unavailable'); };
  await assert.rejects(invoke('adoptOrphans', [hub]), /hub_unreachable/);
  assert.equal(ctx.writes, 0);
  assert.equal(dashboard.messages.length, 0);
  assert.equal(dock.length, 0);
  assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [mine]);
});

test('queued decisions cannot adopt or discard a replacement set on the same Hub', async () => {
  for (const action of decisions) {
    const { ctx, hub, invoke, dock } = fixture();
    const ahead = ctx.queueSubscriptionOp(() => {
      ctx.settings.subscriptionsOrphaned.records = [{ id: 'replacement' }];
    });
    const queued = invoke(action, [hub]);
    await ahead;
    await assert.rejects(queued, /stale_write/);
    assert.deepEqual(ctx.pendingOrphanedSubscriptions(), [{ id: 'replacement' }]);
    assert.equal(ctx.writes, 0);
    assert.equal(dock.length, 0);
  }
});
