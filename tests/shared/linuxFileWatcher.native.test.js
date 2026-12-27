'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { watch } = require('../../src/shared/linuxFileWatcher');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-inotify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function expectAll(t, seen, count, phase) {
  const deadline = Date.now() + 5000;
  while (seen.size < count && Date.now() < deadline) await delay(15);
  t.diagnostic(`${phase}: ${seen.size}/${count}`);
  assert.equal(seen.size, count, phase);
}

test('inotify resumes after rapid directory recreation even when Linux reuses inodes',
  { skip: process.platform !== 'linux' }, async t => {
    const root = fixture(t);
    const dirs = Array.from({ length: 40 }, (_, i) => path.join(root, String(i)));
    for (const dir of dirs) fs.mkdirSync(dir);
    const watcher = watch(root, { reconcileIntervalMs: 0 });
    t.after(() => watcher.close());
    await once(watcher, 'ready');
    const added = new Set();
    const changed = new Set();
    watcher.on('add', file => added.add(file));
    watcher.on('change', file => changed.add(file));

    // Keep the event loop busy until all replacements and initial writes finish.
    let reused = 0;
    for (const dir of dirs) {
      const ino = fs.statSync(dir).ino;
      fs.rmSync(dir, { recursive: true });
      fs.mkdirSync(dir);
      if (fs.statSync(dir).ino === ino) reused++;
      fs.writeFileSync(path.join(dir, 'session.jsonl'), 'first\n');
    }
    t.diagnostic(`same inode: ${reused}/${dirs.length}`);
    await expectAll(t, added, dirs.length, 'discovered during replacement');
    changed.clear();
    for (const dir of dirs) fs.appendFileSync(path.join(dir, 'session.jsonl'), 'later\n');
    await expectAll(t, changed, dirs.length, 'subsequent writes');
  });

test('inotify keeps healthy roots live and retries a denied root when access returns',
  { skip: process.platform !== 'linux' || process.getuid() === 0 }, async t => {
    const root = fixture(t);
    const locked = path.join(root, 'locked');
    const healthy = path.join(root, 'healthy');
    fs.mkdirSync(locked);
    fs.mkdirSync(healthy);
    const file = path.join(locked, 'session.jsonl');
    fs.writeFileSync(file, 'locked');
    fs.chmodSync(locked, 0);
    const watcher = watch([locked, healthy]);
    try {
      await once(watcher, 'ready');
      const added = once(watcher, 'add', { signal: AbortSignal.timeout(5000) });
      const live = path.join(healthy, 'session.jsonl');
      fs.writeFileSync(live, 'live');
      assert.equal((await added)[0], live);
      const recovered = once(watcher, 'add', { signal: AbortSignal.timeout(5000) });
      fs.chmodSync(locked, 0o700);
      assert.equal((await recovered)[0], file);
    } finally {
      fs.chmodSync(locked, 0o700);
      await watcher.close();
    }
  });
