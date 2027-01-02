// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { EventEmitter, once } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { Element: FixtureElement } = require('../helpers/notchPanel');

const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/systemMonitor/index.js'), 'utf8');
const chartsSource = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/systemMonitor/charts.js'), 'utf8');

class SystemElement extends FixtureElement {
  /** @param {string} selector */
  querySelectorAll(selector) {
    if (selector === 'button.sm-card') return super.querySelectorAll('.sm-card').filter((/** @type {SystemElement} */ node) => node.tagName === 'BUTTON');
    if (selector === ':active:is(button,input)') {
      const pressed = this.ownerDocument?.pressed;
      return pressed && this.contains(pressed) && ['BUTTON', 'INPUT'].includes(pressed.tagName) ? [pressed] : [];
    }
    return super.querySelectorAll(selector);
  }
  /** @param {SystemElement} next */
  replaceWith(next) {
    this.parentNode.insertBefore(next, this);
    this.remove();
  }
}

/** @param {object} tokenMonitor @param {InstanceType<typeof FixtureElement>|null} [pane] @param {InstanceType<typeof FixtureElement>|(() => InstanceType<typeof FixtureElement>|null)|null} [share] */
function renderer(tokenMonitor, pane = null, share = null, motion = new EventTarget()) {
  class Meter extends FixtureElement {
    constructor() { super('system-meter', null); }
    /** @param {string} selector */
    closest(selector) {
      if (selector !== '.shell.settings-open') return super.closest(selector);
      const shell = super.closest('.shell');
      return shell?.classList.contains('settings-open') ? shell : null;
    }
    get lastChild() { return this.children.at(-1); }
    visible = true;
    checkVisibility() { return this.visible; }
  }
  /** @type {typeof Meter} */
  let SystemMeter;
  const context = vm.createContext({
    Date,
    HTMLElement: Meter,
    customElements: {
      /** @param {string} _name @param {typeof Meter} ctor */
      define(_name, ctor) { SystemMeter = ctor; }
    },
    document: {
      hidden: false,
      get activeElement() { return pane?.ownerDocument?.activeElement; },
      documentElement: { lang: 'en', dataset: {} },
      getElementById: (/** @type {string} */ id) => id === 'systemPane' ? pane : id === 'monitor-share' ? (typeof share === 'function' ? share() : share) : null,
      querySelectorAll: () => [],
      createElement: (/** @type {string} */ tag) => tag === 'system-meter' ? new SystemMeter() : new SystemElement(tag, pane?.ownerDocument),
      createElementNS: (/** @type {string} */ _ns, /** @type {string} */ tag) => new FixtureElement(tag, null),
      addEventListener() {}
    },
    performance: { now: Date.now },
    devicePixelRatio: 2,
    window: {
      TokenMonitorMotionPreference: { shouldReduceMotion: () => false },
      createProcessPanel(/** @type {{selectMetric?:(key:string)=>void}} */ host) {
        const panel = new FixtureElement('section', null);
        panel.className = 'process-panel';
        let revision = 0;
        let whole = false;
        return {
          request: () => ({ revision }),
          select(/** @type {string} */ key) { whole = true; host?.selectMetric?.(key); },
          close() { whole = false; },
          reset() { revision = 0; whole = false; },
          whole: () => whole,
          update(/** @type {{revision:number}} */ next) { revision = next.revision; },
          view() {
            panel.textContent = String(revision);
            return panel;
          }
        };
      },
      TokenMonitorI18n: { translate: (/** @type {string} */ _lang, /** @type {string} */ key) => key },
      TokenMonitorLiveRateCard: { describe: () => ({ live: false, value: '', entries: [] }) },
      tokenMonitor
    },
    matchMedia: () => motion,
    queueMicrotask: pane ? queueMicrotask : () => {},
    setTimeout: pane || share ? setTimeout : () => {},
    clearTimeout
  });
  vm.runInContext(chartsSource, context);
  const realCharts = context.window.createSystemCharts;
  context.window.createSystemCharts = (/** @type {any} */ host) => {
    const charts = realCharts(host);
    return { ...charts, graph: () => new FixtureElement('svg', null) };
  };
  vm.runInContext(source, context);
  context.window.SystemMonitor.start();
  return context.window.SystemMonitor;
}

/** @param {{mode: string, key?: string, visible?: boolean}[]} surfaces */
function requestsFor(surfaces) {
  /** @type {{needIo: boolean, needStorage: boolean, fleet: boolean, fleetActivity: boolean}[]} */
  const requests = [];
  const monitor = renderer({
    /** @param {{prefs?: boolean, needIo: boolean, needStorage: boolean, fleet: boolean, fleetActivity: boolean}} request */
    async systemRead(request) {
      if (!request.prefs) requests.push(request);
      return null;
    },
    onSystemPrefs() {}
  });
  for (const { mode, key, visible = true } of surfaces) {
    const meter = monitor.meter(mode, key, () => new FixtureElement('svg', null));
    meter.visible = visible;
    meter.connectedCallback();
  }
  monitor.visibility(false);
  return requests;
}

test('only Settings reads initial consent and a late read cannot replace a pushed target', async () => {
  const events = new EventEmitter();
  const share = new FixtureElement('input', null);
  let reads = 0;
  let target;
  const api = {
    onSystemPrefs: events.on.bind(events, 'prefs'),
    async systemRead() {
      reads++;
      await once(events, 'release');
      return { generation: 1, shareTarget: 'old' };
    },
    async systemSetShare(/** @type {boolean} */ _value, /** @type {string} */ displayed) {
      target = displayed;
    }
  };
  renderer(api, new FixtureElement('section', null));
  renderer(api);
  renderer(api, null, share);
  events.emit('prefs', { generation: 2, shareTarget: 'current' });
  events.emit('release');
  await settle();
  share.fire('change');
  assert.equal(target, 'current');
  assert.equal(reads, 1);
});

test('Settings retries a failed consent read without restarting the monitor', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const share = Object.assign(new FixtureElement('input', null), { checked:false, disabled:true });
  let reads = 0;
  renderer({
    onSystemPrefs() {},
    async systemRead() {
      if (++reads === 1) throw Error('IPC unavailable');
      return { generation: 1, shareTarget: 'current', share: true };
    }
  }, null, share);
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(share.checked, true);
  assert.equal(share.disabled, false);
});

test('share controls bind when Settings mounts after the monitor starts', async () => {
  const share = Object.assign(new FixtureElement('input', null), { checked:false, disabled:true });
  /** @type {boolean[]} */
  const saved = [];
  let mounted = false;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() { return { generation: 1, shareTarget: 'current', share: true }; },
    async systemSetShare(/** @type {boolean} */ value) { saved.push(value); }
  }, null, () => mounted ? share : null);
  await settle();
  assert.equal(share.disabled, true);
  mounted = true;
  monitor.bindShareControls();
  monitor.bindShareControls();
  await settle();
  assert.equal(share.checked, true);
  assert.equal(share.disabled, false);
  share.fire('change');
  assert.deepEqual(saved, [true]);
});

test('only visible Home adds storage and I/O demand to a CPU meter', () => {
  for (const visible of [true, false]) {
    const [request] = requestsFor([{ mode: 'home', visible }, { mode: 'bubble', key: 'sysCpu' }]);
    assert.equal(request.needIo, visible);
    assert.equal(request.needStorage, visible);
  }
});

test('storage alone skips live sampling and shares the Home reading in mixed views', async () => {
  const storage = { total: 1000e9, free: 320e9 };
  /** @type {{storageOnly?:boolean,needStorage?:boolean}[]} */
  const requests = [];
  let available = true;
  const monitor = renderer({
    onSystemPrefs() {},
    /** @param {{storageOnly?:boolean,needStorage?:boolean}} request */
    async systemRead(request) {
      requests.push(request);
      if (request.storageOnly) return { storage, refreshAfterMs: 30000 };
      const local = { deviceId:'local', at:Date.now(), ram:1, total:4, storage:available && request.needStorage ? storage : null };
      return { generation:1, localDeviceId:'local', local, history:[], remote:[] };
    }
  });
  const rail = monitor.meter('rail', 'sysStorage', () => new FixtureElement('svg', null));
  const bubble = monitor.meter('bubble', 'sysStorage');
  rail.connectedCallback();
  bubble.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].storageOnly, true);
  assert.equal(rail.lastChild.textContent, '68%');
  assert.match(bubble.textContent, /system.storage68%.*680 GB \/ 1000 GB.*320 GB/);

  const home = monitor.meter('home');
  home.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.match(home.textContent, /system.storage.*68%.*320 GB/);
  available = false;
  monitor.visibility(false);
  await settle();
  assert.equal(rail.lastChild.textContent, '—');
  assert.match(bubble.textContent, /system.unavailable/);
  assert.match(home.textContent, /system.storage.*—.*—/);
});

test('motion changes preserve the latest storage-only reading even when unavailable', async () => {
  const motion = new EventTarget();
  let reads = 0;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead(/** @type {{storageOnly?:boolean}} */ request) {
      reads++;
      if (request.storageOnly) return { storage: reads === 2 ? { total: 100, free: 10 } : null, refreshAfterMs: 30000 };
      const local = { deviceId: 'local', at: Date.now(), storage: { total: 100, free: 32 } };
      return { generation: 1, localDeviceId: 'local', local, history: [], remote: [] };
    }
  }, null, null, motion);
  const rail = (/** @type {string} */ key) => monitor.meter('rail', key, () => new FixtureElement('svg', null));
  const cpu = rail('sysCpu'), storage = rail('sysStorage');
  cpu.connectedCallback();
  storage.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.equal(storage.lastChild.textContent, '68%');
  cpu.disconnectedCallback();
  for (const expected of ['90%', '—']) {
    monitor.visibility(false);
    await settle();
    assert.equal(storage.lastChild.textContent, expected);
    motion.dispatchEvent(new Event('change'));
    assert.equal(storage.lastChild.textContent, expected);
  }
  assert.equal(reads, 3);
});

test('storage-only Dock follows the shared deadline and wakes for live meters', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let polls = 0, live = 0;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead(/** @type {{storageOnly?:boolean}} */ request) {
      if (!request.storageOnly) { live++; return null; }
      polls++;
      return { storage: null, refreshAfterMs: polls === 1 ? 0 : 12000 };
    }
  }, new SystemElement('section', null));
  const rail = (/** @type {string} */ key) => monitor.meter('rail', key, () => new FixtureElement('svg', null));
  rail('sysStorage').connectedCallback();
  await settle();
  assert.equal(polls, 1);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(polls, 2);
  t.mock.timers.tick(11999);
  await settle();
  assert.equal(polls, 2);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(polls, 3);
  rail('sysCpu').connectedCallback();
  await settle();
  assert.equal(live, 1);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(live, 2);
});

test('network meters use basic counters unless another visible meter needs GPU or disk', () => {
  for (const mode of ['rail', 'bubble']) {
    const network = { mode, key: 'sysNet' };
    assert.equal(requestsFor([network])[0].needIo, false);
    for (const key of ['sysGpu', 'sysDisk']) {
      assert.equal(requestsFor([network, { mode: 'rail', key }])[0].needIo, true);
    }
  }
});

test('only the Fleet bubble requests I/O, storage and active session counts', () => {
  const fleetDemand = (/** @type {string} */ mode) => requestsFor([{ mode, key: 'sysFleet' }])
    .map(({ fleet, needIo, needStorage, fleetActivity }) => ({ fleet, needIo, needStorage, fleetActivity }));
  assert.deepEqual(fleetDemand('bubble'), [{ fleet: true, needIo: true, needStorage: true, fleetActivity: true }]);
  assert.deepEqual(fleetDemand('rail'), [{ fleet: true, needIo: false, needStorage: false, fleetActivity: false }]);
  const cpu = { mode: 'bubble', key: 'sysCpu' };
  const fleet = { mode: 'bubble', key: 'sysFleet' };
  assert.equal(requestsFor([cpu, fleet])[0].fleetActivity, true);
  assert.equal(requestsFor([cpu, { ...fleet, visible: false }])[0].fleetActivity, false);
});

test('Fleet bubble layouts share device identity and counts while showing different readings', async () => {
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const row = { at: Date.now() - 5000, cpu: 25, ram: 2 ** 30, total: 8 * 2 ** 30, gpu: 24, rx: 4500, tx: 0, read: 69000 };
      const local = { ...row, deviceId: 'local', storage: { total: 1000e9, free: 320e9 } };
      const remote = [{ ...row, deviceId: 'peer', storage: { total: 500e9, free: 500e9 } }, { ...row, deviceId: 'unknown', ram: 512 * 2 ** 20 }];
      return { generation: 1, localDeviceId: 'local', local, history: [], remote, activeSessionsByDevice: { local: 0, peer: 2 } };
    }
  });
  const bubble = monitor.meter('bubble', 'sysFleet', undefined, 'detailed');
  const compact = monitor.meter('bubble', 'sysFleet');
  bubble.connectedCallback();
  compact.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.notEqual(bubble.dataset.domIsland, compact.dataset.domIsland, 'switching layouts replaces the meter when the card reconciles');
  const [local,peer,unknown] = bubble.querySelectorAll('.sm-dock-peer');
  assert.equal(local.querySelector('.sm-local-tag').textContent, 'system.local');
  assert.equal(peer.querySelector('.sm-local-tag'), null);
  assert.equal(peer.getAttribute('aria-description'), 'system.updatedAgo');
  assert.doesNotMatch(peer.textContent, /system.updatedAgo/);
  assert.equal(local.querySelector('.sm-activity-count').textContent, '0');
  assert.equal(peer.querySelector('.sm-activity-count').textContent, '2');
  assert.equal(unknown.querySelector('.sm-activity-count'), null);
  assert.deepEqual(Array.from(local.querySelectorAll('.sm-title strong'), value => value.textContent), ['25%', '24%', '13%', '68%']);
  assert.deepEqual(Array.from(local.querySelectorAll('.sm-track'), track => track.firstChild.style.width), ['25%', '24%', '12.5%', '68%']);
  assert.match(local.textContent, /1 \/ 8 GiB/);
  assert.match(unknown.textContent, /512 MiB \/ 8 GiB/);
  assert.deepEqual(Array.from(local.querySelectorAll('.sm-dock-transfer'), transfer =>
    Array.from(transfer.querySelectorAll('.sm-dock-rate'), rate => rate.textContent)), [
    ['↓ 4.5 KB/s', '↑ 0 B/s'], ['→ 69 KB/s', '← —']
  ]);
  assert.equal(peer.querySelectorAll('.sm-title strong')[3].textContent, '0%');
  assert.equal(unknown.querySelectorAll('.sm-title strong')[3].textContent, '—');

  const [compactLocal,compactPeer,compactUnknown] = compact.querySelectorAll('.sm-dock-peer');
  assert.equal(compactLocal.querySelector('.sm-local-tag').textContent, 'system.local');
  assert.equal(compactPeer.querySelector('.sm-local-tag'), null);
  assert.doesNotMatch(compactPeer.textContent, /system.updatedAgo/);
  assert.equal(compactPeer.querySelector('.sm-activity-count').textContent, '2');
  assert.equal(compactUnknown.querySelector('.sm-activity-count'), null);
  assert.equal(compactLocal.querySelector('.sm-track'), null);
  assert.deepEqual(Array.from(compactLocal.querySelectorAll('.sm-fleet-reading'), value => value.textContent), ['25%', '13%', '24%', '68%', '4.5K', '69K']);
  assert.equal(compactUnknown.querySelectorAll('.sm-fleet-reading')[1].getAttribute('aria-label'), 'system.memory · 6%');
  assert.equal(compactLocal.querySelectorAll('.sm-fleet-reading')[4].getAttribute('aria-label'), 'system.network · system.down · 4.5 KB/s');
  assert.equal(compactUnknown.querySelectorAll('.sm-fleet-reading')[3].textContent, '—');
});

test('Settings suppresses demand from the covered Home module until closed', () => {
  let reads = 0;
  const monitor = renderer({ onSystemPrefs() {}, systemRead() { reads++; return null; } });
  const shell = new FixtureElement('div', null);
  shell.className = 'shell settings-open';
  const home = monitor.meter('home');
  shell.append(home);
  home.connectedCallback();
  monitor.visibility(false);
  assert.equal(reads, 0);
  shell.classList.remove('settings-open');
  monitor.visibility(false);
  assert.equal(reads, 1);
});

test('Fleet defaults to local first and follows the selected metric except during a press or pause', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = { activeElement: null, pressed: null };
  const pane = new SystemElement('section', doc);
  let cpu = 10;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at: Date.now(), cpu, ram: 1, total: 4 };
      return { generation: 1, localDeviceId: 'local', local, history: [], remote: [{ ...local, deviceId: 'peer', cpu: 50 }] };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const cards = () => pane.querySelectorAll('button.sm-card');
  assert.equal(cards()[0].dataset.key, 'local');
  const options = () => pane.querySelectorAll('.sm-fleet-sort .sm-option');
  const tick = async () => {
    t.mock.timers.tick(1000);
    await settle();
  };
  assert.equal(options()[0].getAttribute('aria-pressed'), 'true');
  options()[1].onclick();
  assert.equal(options()[1].getAttribute('aria-pressed'), 'true');
  assert.equal(options()[1].textContent, 'CPU ↓');
  const peer = cards()[0];
  assert.equal(peer.dataset.key, 'peer');
  peer.focus();
  doc.pressed = peer;
  cpu = 90;
  await tick();
  assert.equal(cards()[0], peer);
  doc.pressed = null;
  await tick();
  assert.equal(cards()[0].dataset.key, 'local');
  assert.match(cards()[0].textContent, /90%/);
  assert.equal(doc.activeElement, cards()[1]);
  assert.equal(cards()[1].dataset.key, 'peer');

  pane.querySelector('.sm-pause').onclick();
  assert.ok(options().every((/** @type {HTMLButtonElement} */ option) => option.disabled));
  cpu = 5;
  await tick();
  assert.equal(cards()[0].dataset.key, 'local');
  assert.match(cards()[0].textContent, /90%/);
  pane.querySelector('.sm-pause').onclick();
  await settle();
  assert.equal(cards()[0].dataset.key, 'peer');
  options()[0].onclick();
  await tick();
  assert.equal(cards()[0].dataset.key, 'local');
  assert.match(cards()[0].textContent, /5%/);
  assert.equal(options()[1].textContent, 'CPU');
});

test('Fleet separates available storage from I/O and ranks both directions of transfers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at: Date.now(), ram: 1, total: 4, rx: 50, tx: 0, read: 40, write: 0 };
      const remote = [
        { ...local, deviceId: 'a', rx: 0, tx: 80, storage: { total: 1000e9, free: 320e9 } },
        { ...local, deviceId: 'b', read: 0, write: 70, storage: { total: 500e9, free: 50e9 } }
      ];
      return { generation: 1, localDeviceId: 'local', local, history: [], remote };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const cards = () => pane.querySelectorAll('button.sm-card');
  const sort = (/** @type {string} */ field) => {
    pane.querySelectorAll('.sm-fleet-sort .sm-option').find(
      (/** @type {HTMLElement} */ option) => option.dataset.focus === 'compare:' + field
    ).onclick();
    return cards()[0].dataset.key;
  };
  assert.equal(cards()[0].querySelectorAll('.sm-peer-number')[3].textContent, '—');
  assert.match(cards()[1].querySelectorAll('.sm-peer-number')[3].textContent, /68%/);
  assert.equal(cards()[0].querySelectorAll('.sm-transfer').length, 4);
  assert.equal(sort('storage'), 'b');
  assert.equal(sort('rx'), 'a');
  assert.equal(sort('read'), 'b');
});

test('Fleet groups network and disk traces by shared scale and preserves remote gaps', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const peer = { deviceId: 'peer', at: Date.now() - 5000, ram: 1, total: 4, rx: 100, tx: 50, read: 0, write: 80 };
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const history = [
        { ...peer, at: peer.at - 40000 }, { ...peer, at: peer.at - 30000, tx: null },
        { ...peer, at: peer.at - 10000 }
      ];
      return { generation: 1, localDeviceId: 'local', local: null, remote: [peer], history };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const cards = pane.querySelectorAll('.sm-transfer');
  assert.deepEqual(cards.map((/** @type {HTMLElement} */ card) => card.dataset.field), ['rx', 'tx', 'read', 'write']);
  const plots = pane.querySelectorAll('.sm-transfer-plot');
  const paths = plots.map((/** @type {HTMLElement} */ plot) =>
    Array.from(plot.querySelectorAll('.sm-spark-line'), line => line.getAttribute('d')));
  assert.deepEqual(paths, [
    ['M20 0L30 0M50 0L60 0', 'M50 50L60 50'],
    ['M20 100L30 100M50 100L60 100', 'M20 0L30 0M50 0L60 0']
  ]);
});

test('Fleet restores stable device order after live speed sorting and Hub reordering', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const peers = ['a', 'b'];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const remote = peers.map(deviceId => ({ deviceId, at: Date.now(), cpu: 50, ram: 1, total: 4 }));
      return { generation: 1, localDeviceId: 'local', local: null, history: [], remote };
    }
  }, pane);
  const update = (/** @type {number} */ speed) => monitor.dashboard(true, 'all', [
    { deviceId: 'a', liveTokPerSec: speed }, { deviceId: 'b', liveTokPerSec: 20 }
  ]);
  const order = () => pane.querySelectorAll('.sm-peer').map((/** @type {HTMLElement} */ card) => card.dataset.key);
  const tabs = () => pane.querySelectorAll('.sm-fleet-sort .sm-option');
  update(10);
  await settle();
  assert.deepEqual(order(), ['local', 'a', 'b']);
  peers.reverse();
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(order(), ['local', 'a', 'b']);
  tabs().at(-1).onclick();
  assert.deepEqual(order(), ['b', 'a', 'local']);
  update(30);
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(order(), ['a', 'b', 'local']);
  tabs()[0].onclick();
  assert.deepEqual(order(), ['local', 'a', 'b']);
});

test('remote details show the selected device’s storage separately from disk I/O', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  let at = Date.now() - 5000;
  let hasStorage = true;
  /** @type {boolean[]} */
  const demand = [];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead(/** @type {{needStorage:boolean}} */ request) {
      demand.push(request.needStorage);
      const local = { deviceId: 'local', at, ram: 1, total: 4, storage: { total: 1000e9, free: 320e9 } };
      const remote = [{ ...local, deviceId: 'peer', storage: hasStorage ? { total: 500e9, free: 80e9 } : null }];
      return { generation: 1, localDeviceId: 'local', local, history: [], remote };
    }
  }, pane);
  monitor.dashboard(true, 'peer', []);
  await settle();
  assert.match(pane.querySelector('.sm-stats').textContent, /system.storage84%/);
  assert.equal(monitor.label('sysDisk'), 'system.diskIO');
  assert.equal(pane.querySelectorAll('.sm-tile').length, 5);
  hasStorage = false;
  at += 3000;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-stats .sm-storage'), null);
  monitor.dashboard(true, 'local', []);
  await settle();
  assert.deepEqual(demand, [false, false, true]);
});

test('Dashboard keeps keyboard focus through sort, range and remote time changes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const doc = { activeElement: null };
  const pane = new SystemElement('section', doc);
  let at = Date.now() - 5000;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const remote = [{ deviceId: 'peer', at, cpu: 20, ram: 1, total: 4 }];
      return { generation: 1, localDeviceId: 'local', local: null, history: [], remote };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const option = () => pane.querySelectorAll('.sm-range .sm-option')[1];
  option().focus();
  option().onclick();
  assert.ok(doc.activeElement === option(), 'sort');
  pane.querySelector('.sm-peer').onclick();
  await settle();
  option().focus();
  option().onclick();
  assert.ok(doc.activeElement === option(), 'range');
  const back = () => pane.querySelector('.sm-heading .sm-option');
  back().focus();
  const plot = pane.querySelector('.sm-focus');
  at += 50;
  t.mock.timers.tick(1000);
  await settle();
  assert.ok(plot && pane.querySelector('.sm-focus') === plot, 'repeated Hub read keeps the plot');
  at += 3000;
  t.mock.timers.tick(1000);
  await settle();
  assert.ok(pane.querySelector('.sm-focus') !== plot, 'new remote reading updates the plot');
  assert.ok(doc.activeElement === back(), 'Back');
});

test('a failed local read clears Home and Dock values until the next sample', async () => {
  const readings = [null, 10, null, 30];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const cpu = readings.shift();
      if (cpu == null) throw Error('system reading unavailable');
      const local = { deviceId: 'local', at: Date.now(), cpu, ram: 1, total: 4 };
      return { generation: 1, localDeviceId: 'local', local, history: [], remote: [] };
    }
  });
  await settle();
  const home = monitor.meter('home');
  const rail = monitor.meter('rail', 'sysCpu', () => new FixtureElement('svg', null));
  home.connectedCallback();
  rail.connectedCallback();
  for (const value of ['—', '10%', '—', '30%']) {
    monitor.visibility(false);
    await settle();
    assert.equal(rail.lastChild.textContent, value);
    assert.equal(home.querySelector('.sm-home-value')?.textContent ?? home.textContent,
      value === '—' ? 'system.unavailable' : value);
  }
});

test('switching off discards a late reading even after re-enabling the monitor', async () => {
  const events = new EventEmitter();
  let calls = 0;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const cpu = ++calls * 10;
      if (calls === 2) await once(events, 'release');
      const local = { deviceId: 'local', at: Date.now(), cpu, ram: 1, total: 4 };
      return { generation: 1, localDeviceId: 'local', local, history: [], remote: [] };
    }
  });
  const home = monitor.meter('home');
  home.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.match(home.textContent, /10%/);
  monitor.visibility(false);
  monitor.stop();
  monitor.visibility(false);
  assert.equal(home.textContent, 'system.unavailable');
  assert.equal(calls, 2);
  monitor.start();
  monitor.visibility(false);
  await settle();
  events.emit('release');
  await settle();
  assert.match(home.textContent, /30%/);
  assert.equal(calls, 3);
});

test('a blocked Dock read cannot keep or restore the former Fleet after a Hub change', async () => {
  const events = new EventEmitter();
  let generation = 1;
  let reads = 0;
  const monitor = renderer({
    onSystemPrefs: events.on.bind(events, 'prefs'),
    async systemRead(/** @type {{prefs?: boolean}} */ request) {
      if (request.prefs) return { generation };
      const snapshot = {
        generation, localDeviceId: 'local', local: null, history: [],
        remote: [{ deviceId: 'peer-' + generation, at: Date.now(), ram: 10, total: 50 }]
      };
      if (++reads === 2) await once(events, 'release');
      return snapshot;
    }
  });
  await settle();
  const bubble = monitor.meter('bubble', 'sysFleet');
  const rail = monitor.meter('rail', 'sysFleet');
  bubble.connectedCallback();
  rail.connectedCallback();
  monitor.visibility(false);
  await settle();
  assert.match(bubble.textContent, /peer-1/);
  assert.equal(rail.lastChild.textContent, '1');

  monitor.visibility(false);
  events.emit('prefs', { generation: ++generation });
  assert.equal(reads, 2);
  assert.doesNotMatch(bubble.textContent, /peer-1/);
  assert.equal(rail.lastChild.textContent, '—');
  assert.doesNotMatch(rail.ariaLabel, /1/);
  events.emit('release');
  await settle();
  assert.doesNotMatch(bubble.textContent, /peer-1/);
  assert.equal(rail.lastChild.textContent, '—');

  monitor.visibility(false);
  await settle();
  assert.match(bubble.textContent, /peer-2/);
  assert.equal(rail.lastChild.textContent, '1');
});

test('a paused Dashboard clears the former Hub and rejects a late reading before Resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new FixtureElement('section', null);
  const events = new EventEmitter();
  let generation = 1;
  const reading = () => ({
    generation, localDeviceId: 'local', local: null, history: [],
    remote: [{ deviceId: 'peer-' + generation, at: Date.now(), ram: 10, total: 50 }]
  });
  let reads = 0;
  const monitor = renderer({
    onSystemPrefs: events.on.bind(events, 'prefs'),
    async systemRead(/** @type {{prefs?: boolean}} */ request) {
      if (request.prefs) return { generation };
      const snapshot = reading();
      reads++;
      if (reads === 2) await once(events, 'release');
      return snapshot;
    }
  }, pane);
  const pause = () => pane.querySelector('.sm-pause');
  monitor.dashboard(true, 'all', []);
  await settle();
  assert.match(pane.textContent, /peer-1/);

  t.mock.timers.tick(1000); // Start another read before pausing.
  pause().onclick();
  events.emit('prefs', { generation });
  await settle();
  assert.match(pane.textContent, /peer-1/, 'a consent update keeps the paused view');

  generation++;
  events.emit('prefs', { generation });
  await settle();
  assert.match(pane.textContent, /system\.waiting/);
  assert.doesNotMatch(pane.textContent, /peer-1/);
  assert.equal(pause().getAttribute('aria-label'), 'system.resume');

  events.emit('release');
  await settle();
  assert.match(pane.textContent, /system\.waiting/);
  assert.equal(reads, 2, 'the binding change does not resume sampling');
  pause().onclick();
  // Resume paints any cached reading synchronously, before the new reply.
  assert.doesNotMatch(pane.textContent, /peer-1/);
  await settle();
  assert.match(pane.textContent, /peer-2/);
  assert.equal(pause().getAttribute('aria-label'), 'system.pause');
});

test('Dashboard refresh keeps local tile nodes and updates values when sensors disappear', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new FixtureElement('section', null);
  let cpu = 10;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at: Date.now(), cpu, ram: 1, total: 4, rx: 100, tx: cpu };
      return { generation: 1, localDeviceId: 'local', local, history: [], remote: [], sensors: cpu === 10 ? { cpuTemp: 55 } : null };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const tile = pane.querySelector('.sm-tile');
  const value = tile.querySelector('.sm-value');
  assert.match(tile.textContent, /55 °C/);
  cpu = 20;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-value'), value);
  assert.match(value.textContent, /20%/);
  assert.doesNotMatch(tile.textContent, /55 °C/);
  assert.match(pane.querySelectorAll('.sm-tile')[3].textContent, /20 B\/s/);
});

test('a scheduled local reply stays off the paused Dashboard until Resume', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new FixtureElement('section', null);
  const events = new EventEmitter();
  let reads = 0;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead(/** @type {{prefs?: boolean}} */ request) {
      if (request.prefs) return { generation: 1 };
      const revision = ++reads;
      if (revision === 2) await once(events, 'release');
      const local = { deviceId: 'local', at: Date.now(), cpu: revision * 10, ram: 1, total: 4 };
      return { generation: 1, revision, localDeviceId: 'local', local, history: [local], remote: [] };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  assert.equal(pane.querySelector('.process-panel').textContent, '1');

  t.mock.timers.tick(1000);
  assert.equal(reads, 2);
  pane.querySelector('.sm-pause').onclick();
  const frozen = pane.textContent;
  events.emit('release');
  await settle();
  t.mock.timers.tick(1000);
  assert.equal(reads, 2, 'a paused Dashboard alone makes no further requests');
  assert.equal(pane.textContent, frozen);

  pane.querySelector('.sm-pause').onclick();
  assert.equal(pane.querySelector('.process-panel').textContent, '2');
  assert.match(pane.querySelector('.sm-value').textContent, /20%/);
  await settle();
});

test('Dashboard omits duplicate headings when header owns the scope and uses the device icon on Fleet drill-down', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const pane = new FixtureElement('section', null);
  const machines = [
    { deviceId: 'local', name: 'Workstation', deviceKind: 'desktop', isLocal: true },
    { deviceId: 't3os', name: 't3os', deviceKind: 'server', activeSessionCount: 1, liveTokPerSec: 17 }
  ];
  const at = Date.now();
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at, cpu: 15, ram: 1, total: 4 };
      const remote = [{ deviceId: 't3os', at, cpu: 25, ram: 2, total: 8 }];
      return { generation: 1, localDeviceId: 'local', local, history: [local], remote };
    }
  }, pane);
  monitor.dashboard(true, 'all', machines);
  await settle();
  const fleetHeading = pane.querySelector('.sm-heading');
  assert.equal(fleetHeading.querySelector('svg'), null);
  assert.equal(fleetHeading.querySelector('b'), null);
  assert.match(fleetHeading.textContent, /dashboard\.fleet\.machineCount/);

  // Drilling down from Fleet keeps the back button and shows the device's own kind icon.
  const remoteCard = pane.querySelectorAll('.sm-peer').find((/** @type {HTMLElement} */ card) => card.dataset.key === 't3os');
  const activity = remoteCard.querySelectorAll('.sm-activity-reading');
  assert.deepEqual(Array.from(activity, reading => reading.textContent), ['1', '17edgeDock.rate.speedUnit']);
  remoteCard.onclick();
  await settle();
  const drillHeading = pane.querySelector('.sm-heading');
  assert.equal(drillHeading.querySelector('svg'), null);
  const back = drillHeading.querySelector('.sm-option');
  assert.equal(back.textContent, 'system.fleet');
  assert.equal(back.querySelector('.back-home-icon').getAttribute('aria-hidden'), 'true');
  assert.equal(drillHeading.querySelector('.device-kind-icon').className, 'device-kind-icon device-kind-server');
  assert.equal(drillHeading.querySelector('b').textContent, 't3os');
  assert.doesNotMatch(drillHeading.textContent, /settings\.age\.justNow|system\.updatedAgo/);

  // Device metadata updates without replacing the heading controls.
  machines[1] = { ...machines[1], deviceKind: 'cloud' };
  monitor.dashboard(true, 'all', machines);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-heading'), drillHeading);
  assert.equal(pane.querySelector('.sm-heading .device-kind-icon').className, 'device-kind-icon device-kind-cloud');
  assert.doesNotMatch(drillHeading.textContent, /system\.updatedAgo/);

  // Selecting the device directly in the header selector hides the duplicate heading and back button.
  monitor.dashboard(true, 't3os', machines);
  await settle();
  const scopedHeading = pane.querySelector('.sm-heading');
  assert.equal(scopedHeading.querySelector('svg'), null);
  assert.equal(scopedHeading.querySelector('b'), null);
  assert.equal(scopedHeading.querySelector('.sm-option'), null);
  assert.doesNotMatch(scopedHeading.textContent, /t3os/);

  monitor.dashboard(true, 'local', machines);
  await settle();
  assert.equal(pane.querySelector('.sm-heading .dash-session-badge').textContent, 'system.local');
});

test('Dashboard labels buffered peer readings only while the peer stops reporting', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const pane = new FixtureElement('section', null);
  const machines = [{ deviceId: 'peer', name: 'Peer' }];
  const reading = { deviceId: 'peer', at: Date.now(), cpu: 25, ram: 2, total: 8 };
  /** @type {typeof reading[]} */
  let remote = [reading];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      return { generation: 1, localDeviceId: 'local', local: null, history: [], remote };
    }
  }, pane);
  monitor.dashboard(true, 'peer', machines);
  await settle();
  const toolbar = pane.querySelector('.sm-toolbar');
  const chart = pane.querySelector('.sm-focus');
  assert.ok(chart);
  assert.equal(pane.querySelector('.sm-stale-reading'), null);

  remote = [];
  t.mock.timers.setTime(reading.at + 45000);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-toolbar'), toolbar);
  assert.equal(pane.querySelector('.sm-focus'), chart);
  assert.equal(pane.querySelector('.sm-stale-reading').textContent, 'system.staleReading');

  remote = [{ ...reading, at: Date.now(), cpu: 34 }];
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-toolbar'), toolbar);
  assert.equal(pane.querySelector('.sm-stale-reading'), null);
  assert.match(pane.querySelector('.sm-body').textContent, /34%/);

  remote = [];
  t.mock.timers.setTime(reading.at + 960000);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-stale-reading'), null);
  assert.equal(pane.querySelector('.sm-body').textContent, 'system.unavailable');
});

test('Dashboard Fleet shows the last update only after a peer stops reporting', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const pane = new FixtureElement('section', null);
  const reading = { deviceId: 'peer', at: Date.now() - 8000, cpu: 25, ram: 2, total: 8 };
  const machines = [
    { deviceId: 'peer', name: 'Peer', platformLabel: 'macOS' },
    { deviceId: 'unseen', name: 'Unseen' }
  ];
  const local = { ...reading, deviceId: 'local' };
  const other = { ...reading, deviceId: 'other' };
  let remote = [reading, other];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      return { generation: 1, localDeviceId: 'local', local, history: [], remote };
    }
  }, pane);
  const card = (/** @type {string} */ id) =>
    pane.querySelectorAll('.sm-peer').find((/** @type {HTMLElement} */ node) => node.dataset.key === id);
  monitor.dashboard(true, 'all', machines);
  await settle();
  assert.equal(card('peer').querySelector('.sm-peer-meta').textContent, 'macOS');
  assert.equal(card('other').querySelector('.sm-peer-meta'), null);
  assert.equal(card('local').querySelector('.sm-peer-status').textContent, 'system.local');
  assert.equal(card('unseen').querySelector('.sm-peer-status').textContent, 'system.unavailable');

  remote = [other];
  t.mock.timers.setTime(reading.at + 45000);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(card('peer').querySelector('.sm-peer-meta').textContent, 'macOS·system.staleReading');
  assert.equal(card('peer').disabled, true);

  remote = [{ ...reading, at: Date.now() }, other];
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(card('peer').querySelector('.sm-peer-meta').textContent, 'macOS');
  assert.equal(card('peer').disabled, false);

  remote = [];
  t.mock.timers.setTime(reading.at + 960000);
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(card('peer').querySelector('.sm-peer-status').textContent, 'system.unavailable');
});

test('Fleet matrix uses sparklines for CPU/GPU, bar-free capacity cells for RAM/Storage, heat tints, and 6-KPI/column sorting', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const now = Date.now();
  const local = {
    deviceId: 'local', at: now, cpu: 19, gpu: 25, ram: 25 * 2 ** 30, total: 48 * 2 ** 30,
    rx: 500e3, tx: 10e3, read: 0, write: 500e3, storage: { total: 2000e9, free: 500e9 }
  };
  const hotPeer = {
    deviceId: 'hot', at: now, cpu: 88, gpu: 82, ram: 14 * 2 ** 30, total: 16 * 2 ** 30,
    rx: 400e3, tx: 4e6, read: 120e6, write: 3e6, storage: { total: 500e9, free: 45e9 }
  };
  const machines = [
    { deviceId: 'local', name: 'Workstation', isLocal: true, activeSessionCount: 0, liveTokPerSec: 0 },
    { deviceId: 'hot', name: 'MacBook', activeSessionCount: 2, liveTokPerSec: 98 }
  ];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      return {
        generation: 1, localDeviceId: 'local', local, remote: [hotPeer],
        history: [{ ...local, at: now - 3000 }, { ...hotPeer, at: now - 3000 }]
      };
    }
  }, pane);
  monitor.dashboard(true, 'all', machines);
  await settle();

  const kpis = pane.querySelectorAll('.sm-fleet-kpis .sm-kpi');
  assert.equal(kpis.length, 6);
  assert.match(kpis[0].textContent, /88%/);
  assert.match(kpis[1].textContent, /82%/);
  assert.match(kpis[5].textContent, /98/);
  assert.doesNotMatch(kpis[5].textContent, /system\.storage/);

  const row = (/** @type {string} */ id) =>
    pane.querySelectorAll('button.sm-card').find((/** @type {HTMLElement} */ node) => node.dataset.key === id);
  const hotMetrics = row('hot').querySelectorAll('.sm-peer-metric');
  assert.equal(hotMetrics.length, 4);
  assert.deepEqual(hotMetrics.map((/** @type {HTMLElement} */ m) => m.dataset.metric), ['sysCpu', 'sysGpu', 'sysRam', 'sysStorage']);
  // No progress bars anywhere in the Fleet matrix; CPU/GPU use inline sparklines, RAM/Storage use clean two-line figures + heat.
  assert.equal(row('hot').querySelector('.sm-track'), null);
  assert.ok(hotMetrics[0].querySelector('.sm-metric-spark'));
  assert.ok(hotMetrics[0].classList.contains('sm-heat-high'));
  assert.ok(hotMetrics[1].querySelector('.sm-metric-spark'));
  assert.ok(hotMetrics[1].classList.contains('sm-heat-med'));
  assert.ok(hotMetrics[2].classList.contains('sm-heat-med'));
  assert.ok(hotMetrics[3].classList.contains('sm-heat-med'));
  assert.ok(row('hot').querySelector('.sm-peer-ai').classList.contains('sm-heat-ai'));
  assert.equal(row('local').querySelector('.sm-peer-ai').classList.contains('sm-heat-ai'), false);

  // Clicking a KPI card sorts by that metric; clicking again restores default order.
  kpis[0].onclick();
  assert.equal(pane.querySelectorAll('button.sm-card')[0].dataset.key, 'hot');
  pane.querySelectorAll('.sm-fleet-kpis .sm-kpi')[0].onclick();
  assert.equal(pane.querySelectorAll('button.sm-card')[0].dataset.key, 'local');

  // Column headers also sort and disable while paused.
  const gpuCol = pane.querySelectorAll('.sm-fleet-header .sm-col-sort')[2];
  gpuCol.onclick();
  assert.equal(pane.querySelectorAll('button.sm-card')[0].dataset.key, 'hot');
  pane.querySelector('.sm-pause').onclick();
  assert.ok(pane.querySelectorAll('.sm-fleet-kpis .sm-kpi').every((/** @type {HTMLButtonElement} */ btn) => btn.disabled));
  assert.ok(pane.querySelectorAll('.sm-fleet-header .sm-col-sort').every((/** @type {HTMLButtonElement} */ btn) => btn.disabled));
});

test('single-device tiles show live sensor sub-telemetry and clear it when sensors disappear', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new FixtureElement('section', null);
  let withSensors = true;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at: Date.now(), cpu: 30, gpu: 40, ram: 8 * 2 ** 30, total: 32 * 2 ** 30, rx: 100, tx: 50 };
      return {
        generation: 1, localDeviceId: 'local', local, history: [], remote: [],
        sensors: withSensors ? { cpuTemp: 58, cpuGHz: 4.85, cpuPower: 74.2, gpuTemp: 46, gpuPower: 38.5 } : null
      };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();
  const tiles = () => pane.querySelectorAll('.sm-tile');
  assert.match(tiles()[0].querySelector('.sm-tile-sub').textContent, /4\.85 GHz · 74\.2 W/);
  assert.match(tiles()[1].querySelector('.sm-tile-sub').textContent, /38\.5 W/);
  assert.match(tiles()[2].querySelector('.sm-tile-sub').textContent, /24 GiB/);
  withSensors = false;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(tiles()[0].querySelector('.sm-tile-sub').textContent, '');
  assert.equal(tiles()[1].querySelector('.sm-tile-sub').textContent, '');
});

test('Fleet shows hardware chip subtitle and dual-trace I/O KPI, and remote drill-down renders symmetric device info', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const now = Date.now();
  const local = {
    deviceId: 'local', at: now, cpu: 19, gpu: 25, ram: 25 * 2 ** 30, total: 48 * 2 ** 30,
    rx: 500e3, tx: 10e3, read: 0, write: 500e3, storage: { total: 2000e9, free: 500e9 },
    info: { system: 'Windows 11 26H2', arch: 'x64', cpu: 'AMD Ryzen 9 9950X3D 16-Core Processor', threads: 32, gpu: 'NVIDIA GeForce RTX 4090', uptime: 213400 }
  };
  const remoteRow = {
    deviceId: 'macbook-m5', at: now, cpu: 66, gpu: 81, ram: 13 * 2 ** 30, total: 16 * 2 ** 30,
    rx: 400e3, tx: 3.8e6, read: 124e6, write: 3.2e6, storage: { total: 500e9, free: 48.9e9 },
    info: { system: 'macOS 27.3', arch: 'arm64', cpu: 'Apple M5', threads: 10, gpu: 'Apple M5 GPU', uptime: 532800 }
  };
  const machines = [
    { deviceId: 'local', name: '9950x3d', deviceKind: 'desktop', platformLabel: 'Windows 11 26H2', isLocal: true, liveTokPerSec: 0 },
    { deviceId: 'macbook-m5', name: 'macbook-m5', deviceKind: 'laptop', platformLabel: 'macOS 27.3', activeSessionCount: 2, liveTokPerSec: 98 }
  ];
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      return {
        generation: 1, localDeviceId: 'local', local, remote: [remoteRow],
        history: [{ ...local, at: now - 3000 }, { ...remoteRow, at: now - 3000 }]
      };
    }
  }, pane);
  monitor.dashboard(true, 'all', machines);
  await settle();

  const localCard = pane.querySelectorAll('button.sm-card')[0];
  const m5Card = pane.querySelectorAll('button.sm-card')[1];
  assert.equal(localCard.querySelector('.sm-peer-hw').textContent, 'Ryzen 9 9950X3D · RTX 4090');
  assert.equal(m5Card.querySelector('.sm-peer-hw').textContent, 'Apple M5 · 10T');
  // Network and Disk I/O each have their own dual-trace KPI card (rx/tx and read/write).
  const kpis = pane.querySelectorAll('.sm-fleet-kpis .sm-kpi');
  assert.equal(kpis[3].querySelectorAll('.sm-kpi-dual .sm-kpi-spark').length, 2);
  assert.equal(kpis[4].querySelectorAll('.sm-kpi-dual .sm-kpi-spark').length, 2);

  // Drill down into remote macbook-m5: symmetric 2-column workbench with Device Info card.
  m5Card.onclick();
  await settle();
  const wb = pane.querySelector('.sm-remote-workbench');
  assert.ok(wb, 'remote view uses symmetric workbench container');
  assert.ok(wb.querySelector('.sm-focus'));
  const infoCard = wb.querySelector('.sm-remote-device');
  assert.ok(infoCard);
  assert.match(infoCard.textContent, /macOS 27\.3/);
  assert.match(infoCard.textContent, /arm64/);
  assert.match(infoCard.textContent, /Apple M5/);
  assert.match(infoCard.textContent, /Apple M5 GPU/);
  assert.match(pane.querySelectorAll('.sm-tile')[0].querySelector('.sm-tile-sub').textContent, /Apple M5 · 10T/);
  assert.match(pane.querySelectorAll('.sm-tile')[1].querySelector('.sm-tile-sub').textContent, /Apple M5 GPU/);
});

test('Fleet ticks reuse KPI and peer sparkline stages in place without rebuilding SVG nodes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 120000 });
  const pane = new SystemElement('section', null);
  let cpu = 22;
  let remoteAt = 115000;
  let remoteCpu = 60;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const now = Date.now();
      const local = { deviceId: 'local', at: now, cpu, gpu: 15, ram: 8 * 2 ** 30, total: 32 * 2 ** 30, rx: 100, tx: 50, read: 200, write: 100 };
      const remote = [{ deviceId: 'peer', at: remoteAt, cpu: remoteCpu, gpu: 40, ram: 10 * 2 ** 30, total: 16 * 2 ** 30, rx: 50, tx: 20, read: 0, write: 0 }];
      return {
        generation: 1, localDeviceId: 'local', local, remote,
        history: [{ ...local, at: now - 1000 }, { ...remote[0], at: remoteAt - 5000 }]
      };
    }
  }, pane);
  monitor.dashboard(true, 'all', [
    { deviceId: 'local', name: 'Workstation', isLocal: true, liveTokPerSec: 10 },
    { deviceId: 'peer', name: 'MacBook', liveTokPerSec: 40 }
  ]);
  await settle();

  const kpiStage = pane.querySelector('.sm-fleet-kpis .sm-kpi .sm-spark-stage');
  const peerCard = pane.querySelectorAll('button.sm-card')[1];
  const peerCpuStage = peerCard.querySelector('.sm-metric-plot .sm-spark-stage');
  const peerNetStage = peerCard.querySelector('.sm-transfer-plot .sm-spark-stage');
  assert.ok(kpiStage && peerCpuStage && peerNetStage);

  cpu = 35;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pane.querySelector('.sm-fleet-kpis .sm-kpi .sm-spark-stage'), kpiStage, 'KPI sparkline stage is reused in place');
  assert.equal(pane.querySelectorAll('button.sm-card')[1], peerCard, 'peer card button is reused in place');
  assert.equal(peerCard.querySelector('.sm-metric-plot .sm-spark-stage'), peerCpuStage, 'peer metric sparkline stage is reused in place');
  assert.equal(peerCard.querySelector('.sm-transfer-plot .sm-spark-stage'), peerNetStage, 'peer transfer stage is reused in place');
  assert.equal(peerCpuStage.dataset.at, String(remoteAt));

  remoteAt += 5000;
  remoteCpu = 72;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(peerCard.querySelector('.sm-metric-plot .sm-spark-stage'), peerCpuStage, 'remote slide updates existing stage in place');
  assert.equal(peerCpuStage.dataset.at, String(remoteAt));
  assert.match(peerCard.textContent, /72%/);
});

test('clicking the active local metric tile toggles back to Device Info while clicking another switches metrics', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pane = new SystemElement('section', null);
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const local = { deviceId: 'local', at: Date.now(), cpu: 30, gpu: 20, ram: 8 * 2 ** 30, total: 32 * 2 ** 30, rx: 10, tx: 5 };
      return { generation: 1, localDeviceId: 'local', local, history: [local], remote: [] };
    }
  }, pane);
  monitor.dashboard(true, 'all', []);
  await settle();

  const tiles = () => pane.querySelectorAll('.sm-tile');
  assert.equal(tiles()[0].getAttribute('aria-pressed'), 'false');

  // First click on CPU opens expanded CPU view.
  tiles()[0].onclick();
  assert.equal(tiles()[0].getAttribute('aria-pressed'), 'true');
  assert.equal(tiles()[1].getAttribute('aria-pressed'), 'false');

  // Clicking GPU switches to GPU expanded view.
  tiles()[1].onclick();
  assert.equal(tiles()[0].getAttribute('aria-pressed'), 'false');
  assert.equal(tiles()[1].getAttribute('aria-pressed'), 'true');

  // Clicking GPU again toggles back to Device Info (no tile pressed).
  tiles()[1].onclick();
  assert.equal(tiles()[0].getAttribute('aria-pressed'), 'false');
  assert.equal(tiles()[1].getAttribute('aria-pressed'), 'false');
});

test('remote device info panel updates in place and preserves scrollTop across Hub readings', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 120000 });
  const pane = new SystemElement('section', null);
  let at = 115000;
  let cpu = 42;
  const monitor = renderer({
    onSystemPrefs() {},
    async systemRead() {
      const remote = [{
        deviceId: 'peer', at, cpu, gpu: 30, ram: 8 * 2 ** 30, total: 16 * 2 ** 30,
        storage: { total: 500e9, free: 100e9 },
        info: { system: 'macOS 27.3', arch: 'arm64', cpu: 'Apple M5', threads: 10, gpu: 'Apple M5 GPU', uptime: 3600 }
      }];
      return { generation: 1, localDeviceId: 'local', local: null, history: [], remote };
    }
  }, pane);
  monitor.dashboard(true, 'peer', [{ deviceId: 'peer', name: 'macbook-m5' }]);
  await settle();

  const remoteInfo = pane.querySelector('.sm-remote-device');
  assert.ok(remoteInfo);
  remoteInfo.scrollTop = 92;

  at += 5000;
  cpu = 77;
  t.mock.timers.tick(1000);
  await settle();

  assert.equal(pane.querySelector('.sm-remote-device'), remoteInfo, 'remote device info card stays mounted across Hub readings');
  assert.equal(remoteInfo.scrollTop, 92, 'remote device info scrollTop is preserved');
  assert.match(remoteInfo.textContent, /77%/);
});
