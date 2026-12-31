'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTrayFocus } = require('../../src/electron/macTrayFocus');
const { resolveTrayLayout, createTrayLayoutItem } = require('../../src/shared/trayLayout');

test('one observer follows app activation, retains the last tool and drops duplicate events', () => {
  const seen = [];
  let activate, starts = 0, stops = 0;
  const focus = createTrayFocus(id => seen.push(id), callback => {
    starts++;
    activate = callback;
    return () => { stops++; };
  });
  focus.enable(false);
  assert.equal(starts, 0);
  focus.enable(true);
  focus.enable(true);
  assert.equal(starts, 1);
  activate('com.openai.codex');
  activate('com.apple.finder');
  activate('com.openai.codex');
  activate('com.google.antigravity');
  activate('com.apple.Safari');
  assert.equal(focus.current(), 'antigravity');
  assert.deepEqual(seen, ['codex', 'antigravity']);
  focus.enable(false);
  focus.enable(false);
  assert.equal(stops, 1);
  assert.equal(focus.current(), '');
});

const row = (provider, accountKey, session, weekly) => ({
  provider, accountKey, status: 'ok',
  windows: [{ kind: 'session', remainingPercent: session }, { kind: 'weekly', remainingPercent: weekly }]
});
const stats = { limits: { providers: [
  row('codex', 'personal', 77, 84), row('codex', 'team', 0, 11),
  row('antigravity', 'other', 1, 90), row('antigravity', 'current', 60, 30)
] } };
const bars = createTrayLayoutItem('doubleBar');
const layout = { version: 3, items: [bars] };
function resolve(options) {
  return resolveTrayLayout(layout, stats, options).items[0].rows;
}

test('both bars follow the same account and never mutate saved sources', () => {
  const before = JSON.stringify(layout);
  const codex = resolve({ followProvider: 'codex', activeAccountKeys: { codex: 'personal' } });
  assert.deepEqual(codex.map(r => r.percent), [77, 84]);
  const ag = resolve({ followProvider: 'antigravity', followAccountKey: 'current', activeAccountKeys: { antigravity: 'other' } });
  assert.deepEqual(ag.map(r => r.percent), [60, 30]);
  assert.ok(ag.every(r => r.selection.provider === 'antigravity'));
  assert.equal(JSON.stringify(layout), before);
  assert.deepEqual(resolve({}).map(r => r.percent), [0, 11]);
});

test('ambiguous or missing data shows unavailable, never another login', () => {
  for (const options of [{ followProvider: 'antigravity' }, { followProvider: 'cursor' },
    { followProvider: 'codex', activeAccountKeys: { codex: 'missing' } }]) {
    assert.ok(resolve(options).every(r => r.provider === options.followProvider && r.percent === null));
  }
});

const fs = require('node:fs');
const vm = require('node:vm');
const app = fs.readFileSync(require.resolve('../../src/electron/renderer/app.js'), 'utf8');
function rendererFunction(name, context) {
  const start = app.indexOf('function ' + name + '(');
  return vm.runInNewContext('(' + app.slice(start, app.indexOf('\n}', start) + 2) + ')', context);
}

function render(provider, local, aggregate) {
  const snapshot = { devices: [
    { deviceId: 'here', limits: { providers: local } },
    { deviceId: 'away', limits: { providers: aggregate } }
  ], limits: { providers: aggregate } };
  const context = {
    state: { settings: { deviceId: 'here' }, stats: snapshot },
    accountIdentityApi: require('../../src/electron/renderer/accountIdentity'),
    trayLayoutApi: require('../../src/shared/trayLayout'),
    legacyAccountOwners: { antigravity: {} }, trayProviderImages: {},
    currentCurrency: () => 'USD', compactTokenDisplayOptions: () => ({ deviceId: 'here' }),
    displayLiveTokenRateSamples: () => [], pluginTrayViews: () => []
  };
  for (const name of ['localDeviceLimitsProviders', 'localLiveCodexProvider', 'customTrayItemProvider']) {
    context[name] = rendererFunction(name, context);
  }
  let result;
  rendererFunction('renderCustomTrayLayout', context)(snapshot, layout, 44, {}, {
    followProvider: provider,
    skipCustomFrame(items) {
      result = { rows: items[0].rows, key: rendererFunction('customTrayFrame', context)('custom', items, {}, true).key };
      return true;
    }
  });
  return result;
}

test('follow resolves a local identity before using the newest shared reading', () => {
  for (const id of ['claude', 'cursor', 'codex', 'antigravity']) {
    const remote = { ...row(id, 'shared', 80, 40), sourceDeviceId: 'away' };
    const local = row(id, 'shared', 20, 10);
    const other = row(id, 'other', 0, 0);
    assert.deepEqual(render(id, [local], [remote, other]).rows.map(r => r.percent), [80, 40]);
    for (const records of [[], [other], [local, other]]) {
      assert.ok(render(id, records, [{ ...remote, sourceDeviceId: undefined }]).rows.every(r => !r.available));
    }
  }
});

test('reset-only windows are unavailable while real zero and used-only readings are valid', () => {
  const reading = row('claude', 'local', null, 0);
  Object.assign(reading.windows[0], { usedPercent: null, showMeter: true, resetsAt: 123 });
  const values = () => render('claude', [reading], [reading]).rows.map(r => [r.available, r.percent]);
  assert.deepEqual(values(), [[false, null], [true, 0]]);
  reading.windows[0].usedPercent = 25;
  assert.deepEqual(values(), [[true, 75], [true, 0]]);
});

test('the tray repaints when a missing bar changes between blank and dash', () => {
  const reading = row('codex', 'personal', 77, 84);
  reading.windows.pop();
  const saved = render('', [reading], [reading]);
  const followed = render('codex', [reading], [reading]);
  assert.deepEqual(saved.rows.map(r => r.percent), [77, null]);
  assert.deepEqual(followed.rows.map(r => r.percent), [77, null]);
  assert.notEqual(saved.key, followed.key);
});
