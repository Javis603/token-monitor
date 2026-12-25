'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const uploadedIcon = require('../fixtures/subscriptionIcon');

function fakeState() {
  const map = new Map();
  return {
    storage: {
      async get(key) { return map.get(key); },
      async put(key, value) { map.set(key, JSON.parse(JSON.stringify(value))); },
      async delete(key) { map.delete(key); },
      async list({ prefix } = {}) {
        const out = new Map();
        for (const [key, value] of map) {
          if (!prefix || key.startsWith(prefix)) out.set(key, value);
        }
        return out;
      }
    },
    map
  };
}

async function hubDO(env = { TOKEN_MONITOR_SECRET: 'shh' }) {
  const worker = await import(pathToFileURL(path.resolve(__dirname, '../../worker/src/index.js')).href);
  const state = fakeState();
  return { hub: new worker.HubDO(state, env), state };
}

function request(method, body, route = method === 'PUT' ? '/api/v2/subscriptions' : '/api/subscriptions') {
  return new Request(`https://hub.example${route}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer shh' },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
}

test('the Worker health response exposes its content-derived build identity', async () => {
  const { hub } = await hubDO();
  const response = await hub.fetch(new Request('https://hub.example/api/health'));
  const health = await response.json();
  assert.equal(response.status, 200);
  assert.equal(health.runtime, 'cloudflare-worker');
  assert.equal(health.hubBuild.runtime, 'cloudflare-worker');
  assert.match(health.hubBuild.coreBuildId, /^sha256:[a-f0-9]{64}$/);
  assert.match(health.hubBuild.runtimeBuildId, /^sha256:[a-f0-9]{64}$/);
});

const RECORD = {
  id: 'sub_1', provider: 'codex', planName: 'Plus',
  amountMinor: 9000, currency: 'HKD', startDate: '2026-05-31'
};

test('the Worker hub keeps one shared subscription list with the same contract as the Node hub', async () => {
  const { hub, state } = await hubDO();

  const empty = await (await hub.fetch(request('GET'))).json();
  assert.deepEqual(empty.subscriptions, []);
  assert.equal(empty.updatedAt, '');

  const written = await (await hub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }))).json();
  assert.equal(written.subscriptions.length, 1);
  assert.notEqual(written.updatedAt, '');
  assert.deepEqual((await (await hub.fetch(request('GET'))).json()).subscriptions, written.subscriptions);

  // The document is one key outside the `dev:` prefix, so listDevices() — and
  // therefore every stats aggregate built from it — never sees it.
  assert.deepEqual([...state.map.keys()], ['subscriptions']);
  assert.deepEqual(await hub.listDevices(), []);

  const stale = await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: '' }));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error, 'stale_write');
  assert.equal((await (await hub.fetch(request('GET'))).json()).subscriptions.length, 1);

  const cleared = await (await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: written.updatedAt }))).json();
  assert.deepEqual(cleared.subscriptions, []);
});

test('the Worker refuses subscription reads without the secret and never publishes them', async () => {
  const { hub } = await hubDO();
  const anonymous = await hub.fetch(new Request('https://hub.example/api/subscriptions'));
  assert.equal(anonymous.status, 401);

  // A Worker is internet-facing with no trusted-LAN fallback, so an unset secret
  // refuses the route outright rather than serving it open.
  const { hub: openHub } = await hubDO({ TOKEN_MONITOR_SECRET: '' });
  assert.equal((await openHub.fetch(new Request('https://hub.example/api/subscriptions'))).status, 503);

  // Public stats are built from device records alone; hand-entered money must
  // never reach them even when the shared list is populated.
  const { hub: publicHub } = await hubDO({ TOKEN_MONITOR_SECRET: 'shh', PUBLIC_STATS_ENABLED: 'true' });
  await publicHub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }));
  const stats = await (await publicHub.fetch(new Request('https://hub.example/api/public/stats'))).json();
  assert.doesNotMatch(JSON.stringify(stats), /subscription/i);
  assert.doesNotMatch(JSON.stringify(stats), /amountMinor/);
});

test('the Worker stores custom icons through the version 2 endpoint', async () => {
  const { hub } = await hubDO();
  const custom = {
    ...RECORD, provider: 'custom', customName: 'Mosaic', customAccountName: 'Personal', customColor: '#36c7ab',
    customIcon: uploadedIcon, customIconMonochrome: true
  };
  const unbound = { ...RECORD, id: 'unbound', bindingMode: 'none', customAccountName: 'Work' };
  const response = await hub.fetch(request('PUT', { subscriptions: [custom, unbound], baseUpdatedAt: '' }));
  assert.equal(response.status, 200);
  const written = await response.json();
  assert.equal(written.version, 2);
  assert.equal(written.subscriptions[0].customIcon, custom.customIcon);
  assert.equal(written.subscriptions[0].customIconMonochrome, true);
  assert.equal(written.subscriptions[0].customColor, custom.customColor);
  assert.equal(written.subscriptions[0].customAccountName, 'Personal');
  assert.equal((await hub.fetch(request('PUT', { subscriptions: [] }))).status, 409);
  const cleared = { subscriptions: [], baseUpdatedAt: written.updatedAt };
  assert.equal((await hub.fetch(request('PUT', cleared, '/api/subscriptions'))).status, 426);
  const read = await (await hub.fetch(request('GET'))).json();
  assert.equal(read.subscriptions[0].customIcon, custom.customIcon);
  assert.equal(read.subscriptions[1].customAccountName, 'Work');
  assert.equal(read.subscriptions[1].bindingMode, 'none');
  const reset = await (await hub.fetch(request('PUT', cleared))).json();
  assert.equal(reset.version, 2);
  assert.deepEqual(reset.subscriptions, []);
});

test('the Worker announces an accepted write on the stream and stamps stats with the version', async () => {
  const { hub } = await hubDO();

  // A hub nobody has written to reports an empty version rather than omitting
  // the field, so a device holding nothing compares equal and asks for nothing.
  assert.equal((await hub.statsWithSubscriptionVersion()).subscriptionsUpdatedAt, '');

  const reasons = [];
  hub.broadcast = async (reason) => { reasons.push(reason); };

  const written = await (await hub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }))).json();
  // Without the broadcast the other devices only find out on their next poll,
  // which is five minutes apart while the stream is up.
  assert.deepEqual(reasons, ['subscriptions']);
  assert.equal((await hub.statsWithSubscriptionVersion()).subscriptionsUpdatedAt, written.updatedAt);

  // A refused write moves nothing, so there is nothing to announce.
  assert.equal((await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: '' }))).status, 409);
  assert.deepEqual(reasons, ['subscriptions']);
});

test('the Worker refuses a malformed write instead of emptying the ledger', async () => {
  const { hub } = await hubDO();
  const written = await (await hub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }))).json();

  for (const bad of [undefined, null, 'oops', 42, { 0: RECORD }]) {
    const response = await hub.fetch(request('PUT', { subscriptions: bad, baseUpdatedAt: written.updatedAt }));
    assert.equal(response.status, 400, `subscriptions: ${JSON.stringify(bad)} should be refused`);
  }
  assert.equal((await (await hub.fetch(request('GET'))).json()).subscriptions.length, 1);

  // An intentional clear still goes through.
  const cleared = await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: written.updatedAt }));
  assert.equal(cleared.status, 200);
});

test('the Worker matches the Node hub on tokens and currencies', async () => {
  const { hub } = await hubDO();
  const first = await (await hub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }))).json();
  const second = await (await hub.fetch(request('PUT', {
    subscriptions: [RECORD, { ...RECORD, id: 'sub_2' }],
    baseUpdatedAt: first.updatedAt
  }))).json();
  // Same millisecond is possible; a repeated token would let a third write
  // holding `first` overwrite this one unnoticed.
  assert.ok(second.updatedAt > first.updatedAt);
  assert.equal((await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: first.updatedAt }))).status, 409);

  // A currency the app carries no rate for is refused, not quietly rewritten:
  // storing 100 ZAR as 100 USD reports an amount the user never entered.
  const unsupported = await hub.fetch(request('PUT', {
    subscriptions: [{ ...RECORD, currency: 'ZAR' }],
    baseUpdatedAt: second.updatedAt
  }));
  assert.equal(unsupported.status, 400);
  assert.match((await unsupported.json()).message, /ZAR/);
  assert.equal((await (await hub.fetch(request('GET'))).json()).subscriptions.length, 2);
  let revision = second.updatedAt;
  for (const currency of ['USD', 'AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'EUR', 'GBP', 'HKD', 'INR', 'JPY', 'KRW', 'SGD', 'TRY', 'TWD']) {
    const response = await hub.fetch(request('PUT', {
      subscriptions: [{ ...RECORD, currency, amountMinor: 49999 }],
      baseUpdatedAt: revision
    }));
    assert.equal(response.status, 200, currency);
    const written = await response.json();
    assert.equal(written.subscriptions[0].currency, currency);
    assert.equal(written.subscriptions[0].amountMinor, 49999);
    revision = written.updatedAt;
  }
});

test('the Worker rejects unsupported currencies inside nested periods and top-up credit conversions', async () => {
  const { hub } = await hubDO();
  const badPeriod = await hub.fetch(request('PUT', {
    subscriptions: [{
      ...RECORD,
      periods: [{ startDate: '2026-05-31', amountMinor: 1000, currency: 'ZAR' }]
    }],
    baseUpdatedAt: ''
  }));
  assert.equal(badPeriod.status, 400);
  assert.match((await badPeriod.json()).message, /ZAR/);

  const badCredit = await hub.fetch(request('PUT', {
    subscriptions: [{
      id: 'top_1',
      provider: 'openrouter',
      kind: 'topup',
      currency: 'CNY',
      topUps: [{ date: '2026-05-31', amountMinor: 10000, creditAmountMinor: 5000, creditCurrency: 'BTC' }]
    }],
    baseUpdatedAt: ''
  }));
  assert.equal(badCredit.status, 400);
  assert.match((await badCredit.json()).message, /BTC/);
});

test('a device that predates plan history cannot write the list at all', async () => {
  const { hub } = await hubDO();
  const written = await (await hub.fetch(request('PUT', { subscriptions: [RECORD], baseUpdatedAt: '' }))).json();
  // Its old route would put every record back without plan history, unbinding,
  // custom services and credits, so it is refused and that device stays read-only.
  const legacy = await hub.fetch(request('PUT', { subscriptions: [], baseUpdatedAt: written.updatedAt }, '/api/subscriptions'));
  assert.equal(legacy.status, 426);
  assert.equal((await legacy.json()).error, 'client_outdated');
  assert.equal((await (await hub.fetch(request('GET'))).json()).subscriptions.length, 1);
});
