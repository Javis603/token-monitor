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

/** @param {object} tokenMonitor @param {InstanceType<typeof FixtureElement>|null} [pane] @param {InstanceType<typeof FixtureElement>|null} [share] */
function renderer(tokenMonitor, pane = null, share = null) {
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
    HTMLElement: Meter,
    customElements: {
      /** @param {string} _name @param {typeof Meter} ctor */
      define(_name, ctor) { SystemMeter = ctor; }
    },
    document: {
      hidden: false,
      get activeElement() { return pane?.ownerDocument?.activeElement; },
      documentElement: { lang: 'en' },
      getElementById: (/** @type {string} */ id) => id === 'systemPane' ? pane : id === 'monitor-share' ? share : null,
      querySelectorAll: () => [],
      createElement: (/** @type {string} */ tag) => tag === 'system-meter' ? new SystemMeter() : new SystemElement(tag, pane?.ownerDocument),
      createElementNS: (/** @type {string} */ _ns, /** @type {string} */ tag) => new FixtureElement(tag, null),
      addEventListener() {}
    },
    window: {
      createSystemCharts: () => ({ graph: () => new FixtureElement('svg', null) }),
      createProcessPanel() {
        const panel = new FixtureElement('section', null);
        panel.className = 'process-panel';
        let revision = 0;
        return {
          request: () => ({ revision }),
          reset() { revision = 0; },
          whole: () => false,
          update(/** @type {{revision:number}} */ next) { revision = next.revision; },
          view() {
            panel.textContent = String(revision);
            return panel;
          }
        };
      },
      TokenMonitorI18n: { translate: (/** @type {string} */ _lang, /** @type {string} */ key) => key },
      tokenMonitor
    },
    matchMedia: () => ({ addEventListener() {} }),
    queueMicrotask() {},
    setTimeout: pane || share ? setTimeout : () => {},
    clearTimeout
  });
  vm.runInContext(source, context);
  context.window.SystemMonitor.start();
  return context.window.SystemMonitor;
}

/** @param {{mode: string, key?: string, visible?: boolean}[]} surfaces */
function requestsFor(surfaces) {
  /** @type {{needIo: boolean, fleet: boolean}[]} */
  const requests = [];
  const monitor = renderer({
    /** @param {{prefs?: boolean, needIo: boolean, fleet: boolean}} request */
    async systemRead(request) {
      if (!request.prefs) requests.push(request);
      return null;
    },
    onSystemPrefs() {}
  });
  for (const { mode, key, visible = true } of surfaces) {
    const meter = monitor.meter(mode, key);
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

test('visible Home requests GPU and disk I/O even when it is the only reading surface', () => {
  assert.deepEqual(requestsFor([{ mode: 'home' }]).map(request => request.needIo), [true]);
});

test('hidden Home does not add I/O demand to a CPU-only surface', () => {
  assert.deepEqual(requestsFor([
    { mode: 'home', visible: false },
    { mode: 'bubble', key: 'sysCpu' }
  ]).map(request => request.needIo), [false]);
});

test('the Fleet bubble requests full readings while the count-only rail skips local I/O', () => {
  const fleetDemand = (/** @type {string} */ mode) => requestsFor([{ mode, key: 'sysFleet' }])
    .map(({ fleet, needIo }) => ({ fleet, needIo }));
  assert.deepEqual(fleetDemand('bubble'), [{ fleet: true, needIo: true }]);
  assert.deepEqual(fleetDemand('rail'), [{ fleet: true, needIo: false }]);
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

test('Fleet defers reordering during a press and restores focus to the same device', async t => {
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
  const peer = cards()[0];
  assert.equal(peer.dataset.key, 'peer');
  peer.focus();
  doc.pressed = peer;
  cpu = 90;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(cards()[0], peer);
  doc.pressed = null;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(cards()[0].dataset.key, 'local');
  assert.equal(doc.activeElement, cards()[1]);
  assert.equal(cards()[1].dataset.key, 'peer');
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
  at += 3000;
  t.mock.timers.tick(1000);
  await settle();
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
