// @ts-check
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../src/electron/renderer/systemMonitor/index.js'), 'utf8');

/** @param {{mode: string, key?: string, visible?: boolean}[]} surfaces */
function requestsFor(surfaces) {
  /** @type {{needIo: boolean, fleet: boolean}[]} */
  const requests = [];
  class Meter {
    dataset = {};
    attributes = new Map();
    visible = true;
    append() {}
    checkVisibility() { return this.visible; }
    closest() { return null; }
    /** @param {string} name @param {string} value */
    setAttribute(name, value) { this.attributes.set(name, value); }
    /** @param {string} name */
    getAttribute(name) { return this.attributes.get(name); }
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
      getElementById: () => null,
      querySelectorAll: () => [],
      createElement: () => new SystemMeter(),
      createElementNS: () => new Meter(),
      addEventListener() {}
    },
    window: {
      createSystemCharts: () => ({}),
      tokenMonitor: {
        /** @param {{prefs?: boolean, needIo: boolean, fleet: boolean}} request */
        systemRead(request) {
          if (!request.prefs) requests.push(request);
          return Promise.resolve(null);
        },
        onSystemPrefs() {}
      }
    },
    matchMedia: () => ({ addEventListener() {} }),
    queueMicrotask() {},
    setTimeout() {},
    clearTimeout() {}
  });
  vm.runInContext(source, context);
  const monitor = context.window.SystemMonitor;
  for (const { mode, key, visible = true } of surfaces) {
    const meter = monitor.meter(mode, key);
    meter.visible = visible;
    meter.connectedCallback();
  }
  monitor.visibility(false);
  return requests;
}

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
