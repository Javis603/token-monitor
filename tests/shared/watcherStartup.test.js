// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installSourceEnvGuard, SOURCE_ENV_KEYS } = require('../helpers/sourceEnv');
const { openWatch } = require('../../src/shared/watchPolicy');
const { createWatcherCoordinator } = require('../../src/shared/watcherHost');

installSourceEnvGuard(test, [...SOURCE_ENV_KEYS, 'CHOKIDAR_USEPOLLING', 'TOKEN_MONITOR_WATCH_POLLING']);

const backends = [
  { name: 'platform', backend: require('../../src/shared/fileWatcher'), usePolling: false }
];
if (process.platform === 'darwin') {
  // Only the extra Chokidar 6 run uses polling. Its recursive macOS watcher can
  // replay fixture creation as an add during discovery, before ready.
  backends.push({ name: 'Chokidar 6 (polling)', backend: require('chokidar').default, usePolling: true });
}
for (const { name, backend, usePolling } of backends) {
  test(`${name} discovery recovers only accepted files modified during watcher startup`, { timeout: 15000 }, async t => {
    const homeDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-startup-'));
    const root = path.join(homeDir, '.claude', 'projects');
    fs.mkdirSync(root, { recursive: true });
    // Simulate the time between requesting a watcher and its child opening
    // the tree. Keep both timestamps clear of filesystem rounding.
    const now = Math.floor(Date.now() / 1000);
    for (const [name, age] of Object.entries({ 'old.jsonl': 60, 'new.jsonl': 2, 'ignored.txt': 2, 'future.jsonl': -60 })) {
      const file = path.join(root, name);
      fs.writeFileSync(file, '{}\n');
      fs.utimesSync(file, now, now - age);
    }
    /** @type {string[]} */
    const events = [];
    const watcher = openWatch(backend, {
      dirs: [root], clients: 'claude', homeDir, usePolling, watchSinceMs: (now - 30) * 1000
    }, (/** @type {string} */ event, /** @type {string} */ file) => events.push(event + ':' + path.basename(file)));
    t.after(async () => {
      await watcher.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });
    await once(watcher, 'ready', { signal: t.signal });
    assert.deepEqual(events, ['change:new.jsonl']);
  });

  test(`${name} discovery uses the transcript target's timestamp for file links`, { timeout: 15000 }, async t => {
    const homeDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-startup-links-'));
    const root = path.join(homeDir, '.claude', 'projects');
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    fs.mkdirSync(root, { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    try {
      for (const [name, targetAge, linkAge] of /** @type {const} */ ([['recent', 2, 60], ['historical', 60, 2]])) {
        const target = path.join(homeDir, name);
        const link = path.join(root, name + '.jsonl');
        fs.writeFileSync(target, '{}\n');
        fs.utimesSync(target, now, now - targetAge);
        fs.symlinkSync(target, link, 'file');
        fs.lutimesSync(link, now, now - linkAge);
      }
      const directory = path.join(homeDir, 'external');
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'hidden.jsonl'), '{}\n');
      fs.symlinkSync(directory, path.join(root, 'directory.jsonl'), 'dir');
    } catch (error) {
      if (process.platform === 'win32' && error instanceof Error && 'code' in error && error.code === 'EPERM') {
        return t.skip('Windows symlink privilege unavailable');
      }
      throw error;
    }
    /** @type {string[]} */
    const events = [];
    const watcher = openWatch(backend, {
      dirs: [root], clients: 'claude', homeDir, usePolling, watchSinceMs: (now - 30) * 1000
    }, (/** @type {string} */ event, /** @type {string} */ file) => events.push(event + ':' + file));
    try {
      await once(watcher, 'ready', { signal: t.signal });
      assert.deepEqual(events, ['change:' + path.join(root, 'recent.jsonl')]);
    } finally {
      await watcher.close();
    }
  });
}

test('discovery accepts BigInt timestamps and lets real events supersede pending observations', () => {
  const emitter = new EventEmitter();
  const file = path.resolve('example.jsonl');
  /** @type {string[]} */
  const events = [];
  const backend = {
    /** @param {string[]} _dirs @param {{ignored?: (file: string, stats: object) => boolean}} options */
    watch(_dirs, options) {
      const stats = { isFile: () => true, mtimeMs: BigInt(Date.now()) };
      options.ignored?.(file.split(path.sep).join('/'), stats);
      options.ignored?.(file + '.added', stats);
      options.ignored?.(file + '.other', stats);
      options.ignored?.(file + '.other', stats);
      return emitter;
    }
  };
  openWatch(backend, { dirs: [path.dirname(file)], watchSinceMs: Date.now() - 1000 },
    (/** @type {string} */ event, /** @type {string} */ target) => events.push(event + ':' + target));
  emitter.emit('all', 'unlink', file);
  emitter.emit('all', 'add', file + '.added');
  emitter.emit('ready');
  assert.deepEqual(events, ['unlink:' + file, 'add:' + file + '.added', 'change:' + file + '.other']);
});

for (const ready of [false, true]) {
  test(`fallback recovers only the current startup window when the worker exits ${ready ? 'after' : 'before'} ready`, t => {
    const day = 86400000;
    const started = Date.now() - 5 * day;
    let now = started;
    t.mock.method(Date, 'now', () => now);
    class Worker extends EventEmitter {
      unref() {}
      /** @param {{revision: number}} message */
      postMessage({ revision }) {
        // An obsolete owner's readiness must not close this owner's gap.
        this.emit('message', { type: 'ready', revision: ready ? revision : revision - 1 });
        now += 5 * day;
        this.emit('exit', 1);
      }
    }
    const fallback = Object.assign(new EventEmitter(), { close() {} });
    /** @param {string[]} _dirs @param {{ignored: (file: string, stats: object) => boolean}} options */
    function watch(_dirs, options) {
      const isFile = () => true;
      options.ignored('historical.jsonl', { isFile, mtimeMs: started - day });
      options.ignored('first-day.jsonl', { isFile, mtimeMs: started + 100 });
      options.ignored('handoff.jsonl', { isFile, mtimeMs: now });
      return fallback;
    }
    t.mock.method(require('../../src/shared/fileWatcher'), 'watch', watch);
    /** @type {string[]} */
    const files = [];
    const host = createWatcherCoordinator({ Worker }).acquire({ dirs: [], watchSinceMs: started }, {
      onEvent(/** @type {string} */ _event, /** @type {string} */ file) { files.push(file); }
    });
    t.after(() => host.close());
    fallback.emit('ready');
    assert.deepEqual(files, ready ? ['handoff.jsonl'] : ['first-day.jsonl', 'handoff.jsonl']);
  });
}
