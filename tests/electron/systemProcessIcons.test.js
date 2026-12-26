// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { iconQueue } = require('../../src/electron/systemMonitor/processIcons.mts');

test('clearing process icons drops queued work without starting a second loader', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new EventEmitter();
  /** @type {string[]} */
  const calls = [];
  const icons = iconQueue({
    iconKey: pid => String(pid),
    async artwork(key) {
      calls.push(key);
      if (calls.length === 1) {
        await once(first, 'done');
        return 'old-icon';
      }
      return 'icon-' + key;
    }
  });
  icons.decorate([{ pid: 1 }, { pid: 2 }]);
  await settle();
  icons.clear();
  icons.decorate([{ pid: 1 }, { pid: 3 }, { pid: 3 }]);
  await settle();
  assert.deepEqual(calls, ['1']);

  first.emit('done');
  await settle();
  assert.deepEqual(icons.decorate([{ pid: 1 }]), [{ pid: 1 }], 'the old result was discarded');
  t.mock.timers.runAll();
  await settle();
  t.mock.timers.runAll();
  await settle();
  assert.deepEqual(calls, ['1', '1', '3']);
  assert.deepEqual(icons.decorate([{ pid: 1 }, { pid: 3 }]), [{ pid: 1, icon: 'icon-1' }, { pid: 3, icon: 'icon-3' }]);
  icons.clear();
});
