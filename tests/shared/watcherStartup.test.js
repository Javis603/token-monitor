// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { once, EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { installSourceEnvGuard } = require('../helpers/sourceEnv');
const { openWatch } = require('../../src/shared/watchPolicy');

installSourceEnvGuard(test);

const backends = {
  platform: require('../../src/shared/fileWatcher'),
  ...(process.platform === 'darwin' ? { 'Chokidar 6': require('chokidar').default } : {})
};
for (const [name, backend] of Object.entries(backends)) {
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
      dirs: [root], clients: 'claude', homeDir, watchSinceMs: (now - 30) * 1000
    }, (/** @type {string} */ event, /** @type {string} */ file) => events.push(event + ':' + path.basename(file)));
    t.after(async () => {
      await watcher.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    });
    await once(watcher, 'ready', { signal: t.signal });
    assert.deepEqual(events, ['change:new.jsonl']);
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
      options.ignored?.(file, stats);
      options.ignored?.(file + '.other', stats);
      options.ignored?.(file + '.other', stats);
      return emitter;
    }
  };
  openWatch(backend, { dirs: [path.dirname(file)], watchSinceMs: Date.now() - 1000 },
    (/** @type {string} */ event, /** @type {string} */ target) => events.push(event + ':' + target));
  emitter.emit('all', 'unlink', file);
  emitter.emit('ready');
  assert.deepEqual(events, ['unlink:' + file, 'change:' + file + '.other']);
});
