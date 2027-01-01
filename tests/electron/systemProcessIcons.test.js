// @ts-check
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { iconQueue, processIcons } = require('../../src/electron/systemMonitor/processIcons.mts');

test('icon keys are batched, stay private and cannot refill a cleared queue', async () => {
  const rows = [{ pid: 1, name: 'editor' }, { pid: 2, name: 'unknown' }];
  /** @type {string[]} */
  const calls = [];
  const icons = iconQueue({
    async iconKeys(batch) {
      assert.deepEqual(batch, rows);
      return ['/private/editor.png', undefined];
    },
    async artwork(key) { calls.push(key); return 'image'; }
  });
  const pending = icons.decorate(rows);
  icons.clear();
  await pending;
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(await icons.decorate(rows), [rows[0], {...rows[1], icon: ''}]);
  await settle();
  assert.deepEqual(await icons.decorate(rows), [{...rows[0], icon: 'image'}, {...rows[1], icon: ''}]);
  assert.deepEqual(calls, ['/private/editor.png']);
});

test('clearing process icons drops queued work without starting a second loader', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = new EventEmitter();
  /** @type {string[]} */
  const calls = [];
  const icons = iconQueue({
    iconKeys: async rows => rows.map(({pid}) => String(pid)),
    async artwork(key) {
      calls.push(key);
      if (calls.length === 1) {
        await once(first, 'done');
        return 'old-icon';
      }
      if (key === '3') throw Error('unavailable');
      return 'icon-' + key;
    }
  });
  await icons.decorate([{ pid: 1 }, { pid: 2 }]);
  await settle();
  icons.clear();
  await icons.decorate([{ pid: 1 }, { pid: 3 }, { pid: 3 }]);
  await settle();
  assert.deepEqual(calls, ['1']);

  first.emit('done');
  await settle();
  assert.deepEqual(await icons.decorate([{ pid: 1 }]), [{ pid: 1 }], 'the old result was discarded');
  t.mock.timers.runAll();
  await settle();
  t.mock.timers.runAll();
  await settle();
  assert.deepEqual(await icons.decorate([{ pid: 1 }, { pid: 3 }]), [{ pid: 1, icon: 'icon-1' }, { pid: 3, icon: '' }]);
  await settle();
  assert.deepEqual(calls, ['1', '1', '3'], 'failed artwork is cached as a miss');
  icons.clear();
});

test('all desktop platforms use the sampler for icon identity', async t => {
  const rows = [{pid:process.pid}];
  const lookup = t.mock.fn(async () => [undefined]);
  const icons = processIcons(/** @type {typeof import('electron')} */ ({}),lookup);
  assert.deepEqual(await icons.decorate(rows), [{...rows[0],icon:''}]);
  assert.equal(lookup.mock.callCount(),1);
});
