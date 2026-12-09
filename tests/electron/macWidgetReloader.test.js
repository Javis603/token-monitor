'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  DEFAULT_WIDGET_KIND,
  requestMacWidgetReload,
  resetMacWidgetReloadThrottle
} = require('../../src/electron/macWidget/reloader');

function fixture(t, { withLibrary = true } = {}) {
  const contents = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-reloader-'));
  const resourcesPath = path.join(contents, 'Resources');
  const library = path.join(contents, 'Frameworks', 'libTokenMonitorWidgetReload.dylib');
  fs.mkdirSync(resourcesPath);
  fs.mkdirSync(path.dirname(library));
  if (withLibrary) fs.writeFileSync(library, '');
  resetMacWidgetReloadThrottle();
  t.after(() => {
    resetMacWidgetReloadThrottle();
    fs.rmSync(contents, { recursive: true, force: true });
  });
  return { resourcesPath, library };
}

function fakeScheduler(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = nextId++;
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(milliseconds) {
      now += milliseconds;
      for (const [id, timer] of [...timers.entries()]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
    pendingCount() { return timers.size; }
  };
}

test('opens the library in Frameworks and dispatches the configured kind in-process', (t) => {
  const { resourcesPath, library } = fixture(t);
  const calls = [];
  const options = {
    platform: 'darwin',
    resourcesPath,
    scheduler: fakeScheduler(),
    loadWidgetReload: (file) => (kind) => calls.push([file, kind])
  };

  assert.deepEqual(requestMacWidgetReload(options), { ok: true, widgetKind: DEFAULT_WIDGET_KIND });
  assert.equal(requestMacWidgetReload(options).reason, 'throttled');
  assert.deepEqual(calls, [[library, DEFAULT_WIDGET_KIND]]);
});

test('does not load WidgetKit on unsupported systems or without the bundled library', (t) => {
  const { resourcesPath } = fixture(t, { withLibrary: false });
  const options = {
    platform: 'darwin',
    resourcesPath,
    loadWidgetReload: () => assert.fail('unexpected library load')
  };
  assert.equal(requestMacWidgetReload({ ...options, platform: 'linux' }).reason, 'unsupported-platform');
  assert.equal(requestMacWidgetReload({ ...options, runtimeSupported: false }).reason, 'unsupported-os');
  assert.equal(requestMacWidgetReload(options).reason, 'library-missing');
});

test('drops a throttled reload when its owner expires before the timer fires', (t) => {
  const { resourcesPath } = fixture(t);
  const scheduler = fakeScheduler();
  const calls = [];
  let current = true;
  const options = {
    platform: 'darwin',
    resourcesPath,
    scheduler,
    loadWidgetReload: () => (kind) => calls.push(kind)
  };

  assert.equal(requestMacWidgetReload({ ...options, widgetKind: 'leading' }).ok, true);
  assert.equal(requestMacWidgetReload({
    ...options,
    widgetKind: 'stale-trailing',
    isCurrent: () => current
  }).reason, 'throttled');
  current = false;
  scheduler.advance(30_000);

  assert.deepEqual(calls, ['leading']);
  assert.equal(scheduler.pendingCount(), 0);
});

test('ten rapid changes produce only leading and trailing reloads with the latest kind', (t) => {
  const { resourcesPath } = fixture(t);
  const scheduler = fakeScheduler();
  const calls = [];
  const options = {
    platform: 'darwin',
    resourcesPath,
    scheduler,
    loadWidgetReload: () => (kind) => calls.push(kind)
  };

  for (let index = 0; index < 10; index += 1) {
    requestMacWidgetReload({ ...options, widgetKind: 'kind-' + index });
  }
  assert.deepEqual(calls, ['kind-0']);
  assert.equal(scheduler.pendingCount(), 1);
  scheduler.advance(29_999);
  assert.deepEqual(calls, ['kind-0']);
  scheduler.advance(1);
  assert.deepEqual(calls, ['kind-0', 'kind-9']);
  assert.equal(scheduler.pendingCount(), 0);
  scheduler.advance(30_000);
  assert.deepEqual(calls, ['kind-0', 'kind-9']);
});

test('bridge failures are logged and do not throttle the next request', (t) => {
  const { resourcesPath } = fixture(t);
  const scheduler = fakeScheduler();
  const messages = [];
  const options = {
    platform: 'darwin',
    resourcesPath,
    scheduler,
    logger: (message) => messages.push(message)
  };
  const failed = requestMacWidgetReload({
    ...options,
    loadWidgetReload: () => { throw new Error('load failed'); }
  });
  assert.equal(failed.reason, 'reload-failed');
  assert.match(messages[0], /timeline reload failed: load failed/);

  const calls = [];
  assert.equal(requestMacWidgetReload({
    ...options,
    loadWidgetReload: () => (kind) => calls.push(kind)
  }).ok, true);
  assert.deepEqual(calls, [DEFAULT_WIDGET_KIND]);
  assert.equal(scheduler.pendingCount(), 0);
});
