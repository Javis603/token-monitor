// @ts-check
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const fileWatcher = require('../../src/shared/fileWatcher');
const { openWatch, watcherOptions, WATCH_DESCRIPTOR_ERROR_CODES } = require('../../src/shared/watchPolicy');
const { createWatcherCoordinator } = require('../../src/shared/watcherHost');
const { installSourceEnvGuard, SOURCE_ENV_KEYS } = require('../helpers/sourceEnv');

installSourceEnvGuard(test, [...SOURCE_ENV_KEYS, 'CHOKIDAR_USEPOLLING', 'TOKEN_MONITOR_WATCH_POLLING']);

const macOnly = { skip: process.platform === 'darwin' ? false : 'macOS native watcher', timeout: 60_000 };

/** @param {() => unknown} condition @param {string} label */
async function until(condition, label, timeoutMs = 20_000) {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await delay(20);
  }
}

/** @param {import('node:test').TestContext} t */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-mac-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * Opens a watcher and proves that each root's stream delivers, since `ready`
 * only means that discovery finished.
 * @param {import('node:test').TestContext} t
 * @param {() => any} open
 * @param {string[]} probeDirs
 */
async function live(t, open, probeDirs) {
  /** @type {string[]} */
  const events = [];
  const watcher = open();
  t.after(() => watcher.close());
  watcher.on('all', (/** @type {string} */ event, /** @type {string} */ file) => events.push(`${event} ${file}`));
  await new Promise((resolve, reject) => { watcher.once('ready', resolve); watcher.once('error', reject); });
  for (const dir of probeDirs) {
    const probe = path.join(dir, 'probe.db');
    let next = 0;
    await until(() => {
      if (events.some((entry) => entry.endsWith(probe))) return true;
      if (performance.now() > next) { fs.appendFileSync(probe, 'x'); next = performance.now() + 1500; }
      return false;
    }, `the stream of ${dir}`);
    fs.rmSync(probe);
    await until(() => events.includes(`unlink ${probe}`), 'the probe removal');
  }
  events.length = 0;
  const saw = (/** @type {string} */ event, /** @type {string} */ file) =>
    until(() => events.includes(`${event} ${file}`), `${event} ${path.basename(file)}; saw ${events.join(', ')}`);
  return { watcher, events, saw };
}

test('a tree over the FSEvents directory limit stays on native events', macOnly, async (t) => {
  const root = tempDir(t);
  for (let index = 0; index < 4200; index += 1) fs.mkdirSync(path.join(root, `d${index}`));
  const target = path.join(root, 'd4199', 'session.jsonl');
  fs.writeFileSync(target, '{}\n');

  // The real watch process: it is killed on failure, while closing thousands
  // of refused streams in this process would take minutes.
  /** @type {string[]} */
  const seen = [];
  /** @type {any[]} */
  const errors = [];
  let ready = false;
  const handle = createWatcherCoordinator().acquire({ dirs: [root], clients: '', usePolling: false }, {
    onReady: () => { ready = true; },
    onError: (/** @type {Error} */ error) => errors.push(error),
    onEvent: (/** @type {string} */ _event, /** @type {string} */ file) => seen.push(file)
  });
  t.after(() => handle.close({ skipClose: true }));
  await until(() => ready || errors.length, 'discovery');
  let next = 0;
  await until(() => {
    if (seen.includes(target) || errors.length) return true;
    if (performance.now() > next) { fs.appendFileSync(target, '{}\n'); next = performance.now() + 1500; }
    return false;
  }, 'an event in the last directory');
  assert.deepEqual(errors, []);
});

test('one directory watch per root finds new Orca slots and prunes the rest', macOnly, async (t) => {
  const home = tempDir(t);
  const orca = path.join(home, 'Library', 'Application Support', 'orca');
  const sessions = path.join(orca, 'agy-sessions');
  fs.mkdirSync(path.join(sessions, 'old', 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(sessions, 'old', 'brain'));
  const { watcher, events, saw } = await live(t, () => openWatch(fileWatcher, {
    dirs: [orca], usageDirs: [orca], clients: 'antigravity', homeDir: home, env: { HOME: home },
    orcaUserDataDirs: [orca], usePolling: false
  }), [path.join(sessions, 'old', 'conversations')]);
  assert.equal(watcher.trees.size, 1);

  const slot = path.join(sessions, 'new');
  const database = path.join(slot, 'conversations', 'chat.db');
  fs.mkdirSync(path.dirname(database), { recursive: true });
  fs.mkdirSync(path.join(slot, 'brain'));
  fs.writeFileSync(path.join(slot, 'brain', 'noise.db'), 'x');
  fs.writeFileSync(database, 'x');
  await saw('addDir', slot);
  await saw('add', database);
  fs.appendFileSync(database, 'y');
  await saw('change', database);

  // A finished slot can also arrive in one move.
  const staged = path.join(home, 'staged');
  fs.mkdirSync(path.join(staged, 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(staged, 'conversations', 'moved.db'), 'x');
  fs.renameSync(staged, path.join(sessions, 'moved'));
  await saw('add', path.join(sessions, 'moved', 'conversations', 'moved.db'));

  fs.rmSync(slot, { recursive: true });
  await saw('unlink', database);
  await saw('unlinkDir', slot);
  assert.equal(events.some((entry) => entry.includes('brain')), false);
  assert.equal(watcher.trees.size, 1);
});

test('writes through an open handle are reported before the writer closes', macOnly, async (t) => {
  const root = tempDir(t);
  const files = ['chat.db-wal', 'rollout.jsonl'].map((name) => path.join(root, name));
  for (const file of files) fs.writeFileSync(file, 'x');
  const { saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root]);
  const created = path.join(root, 'created.db-wal');
  const handles = [...files, created].map((file) => fs.openSync(file, 'a'));
  t.after(() => { for (const fd of handles) fs.closeSync(fd); });
  await saw('add', created);
  for (const fd of handles) fs.writeSync(fd, 'more');
  for (const file of [...files, created]) await saw('change', file);
});

test('an atomically replaced file is one change and keeps reporting open writes', macOnly, async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'session.jsonl');
  fs.writeFileSync(file, 'x');
  const staged = path.join(tempDir(t), 'staged');
  const { events, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root]);
  fs.writeFileSync(staged, 'replacement');
  fs.renameSync(staged, file);
  await saw('change', file);
  // Late directory-stream reports of the same write must not count again.
  await delay(1000);
  assert.deepEqual(events, [`change ${file}`]);

  events.length = 0;
  const fd = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(fd));
  fs.writeSync(fd, 'more');
  await saw('change', file);

  // Renamed away and back within the grace period is a change, not a removal.
  events.length = 0;
  fs.renameSync(file, staged);
  await delay(60);
  fs.renameSync(staged, file);
  await saw('change', file);
  assert.equal(events.includes(`unlink ${file}`), false);
});

test('openWatch preserves an explicit link to an ancestor while sharing ordinary child roots', macOnly, async t => {
  const base = tempDir(t);
  const tree = path.join(base, 'tree');
  const nested = path.join(tree, 'nested');
  const up = path.join(tree, 'up');
  fs.mkdirSync(nested, { recursive: true });
  fs.symlinkSync(base, up);
  fs.writeFileSync(path.join(base, 'outside.jsonl'), 'x');
  const watcher = openWatch(fileWatcher, { dirs: [tree, nested, up] });
  t.after(() => watcher.close());
  await new Promise((resolve, reject) => { watcher.once('ready', resolve); watcher.once('error', reject); });
  assert.deepEqual([...watcher.roots], [tree, up]);
  assert.deepEqual([...watcher.trees.keys()], [tree, up]);
  assert.ok(watcher.getWatched()[up].includes('outside.jsonl'));
});

test('linked directories are followed, retargeted and never looped', macOnly, async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  const link = path.join(root, 'link');
  for (const name of ['one', 'two']) fs.mkdirSync(path.join(outside, name, 'nested'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'one'), link);
  fs.symlinkSync(root, path.join(root, 'loop'));
  fs.symlinkSync(path.join(root, 'loop'), path.join(outside, 'one', 'back'));
  const { watcher, events, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)),
    [root, path.join(link, 'nested')]);
  assert.equal(watcher.trees.size, 2, 'the root and the one link that is not a loop');

  fs.writeFileSync(path.join(outside, 'one', 'nested', 'a.jsonl'), 'x');
  await saw('add', path.join(link, 'nested', 'a.jsonl'));

  fs.writeFileSync(path.join(outside, 'two', 'nested', 'b.jsonl'), 'x');
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(outside, 'two'), link);
  await saw('unlink', path.join(link, 'nested', 'a.jsonl'));
  await saw('add', path.join(link, 'nested', 'b.jsonl'));
  assert.equal(watcher.trees.size, 2);

  // The link stays in place while its target disappears and returns.
  events.length = 0;
  fs.rmSync(path.join(outside, 'two'), { recursive: true });
  await saw('unlinkDir', link);
  fs.mkdirSync(path.join(outside, 'two', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'two', 'nested', 'c.jsonl'), 'x');
  await saw('add', path.join(link, 'nested', 'c.jsonl'));
  assert.equal(watcher.trees.size, 2);

  // Removing the link while its target is missing releases the target's watch.
  events.length = 0;
  fs.rmSync(path.join(outside, 'two'), { recursive: true });
  await saw('unlinkDir', link);
  fs.unlinkSync(link);
  await until(() => watcher.trees.size === 1, 'the release of the target');
});

test('a removed directory releases links below it whose target is missing', macOnly, async (t) => {
  const root = tempDir(t);
  const target = path.join(tempDir(t), 'target');
  const project = path.join(root, 'project');
  const link = path.join(project, 'link');
  fs.mkdirSync(target);
  fs.mkdirSync(project);
  fs.symlinkSync(target, link);
  const { watcher, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root, link]);
  fs.rmSync(target, { recursive: true });
  await saw('unlinkDir', link);
  fs.rmSync(project, { recursive: true });
  await saw('unlinkDir', project);
  assert.equal(watcher.trees.size, 1);
});

for (const change of ['retargeted', 'recreated']) {
  test(`a ${change} link releases the links its old target contained`, macOnly, async (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    const link = path.join(root, 'link');
    const [one, two, deep] = ['one', 'two', 'deep'].map((name) => path.join(outside, name));
    for (const dir of [one, two, deep]) fs.mkdirSync(dir);
    fs.symlinkSync(deep, path.join(one, 'nested'));
    fs.symlinkSync(one, link);
    const { watcher, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)),
      [root, link, path.join(link, 'nested')]);
    assert.equal(watcher.trees.size, 3);
    fs.writeFileSync(path.join(two, 'b.jsonl'), 'x');
    if (change === 'retargeted') {
      fs.unlinkSync(link);
      fs.symlinkSync(two, link);
    } else {
      fs.rmSync(one, { recursive: true });
      await saw('unlinkDir', link);
      fs.renameSync(two, one);
    }
    await saw('add', path.join(link, 'b.jsonl'));
    assert.deepEqual([...watcher.trees.keys()], [root, link]);
  });
}

for (const isRoot of [false, true]) {
  test(`a linked ${isRoot ? 'root' : 'directory'} retargeted to a missing directory finds it later`, macOnly, async (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    const link = path.join(root, 'link');
    const old = path.join(outside, 'old');
    const retarget = (/** @type {string} */ name) => {
      fs.unlinkSync(link);
      fs.symlinkSync(path.join(outside, name), link);
    };
    fs.mkdirSync(old);
    fs.symlinkSync(old, link);
    const { watcher, events, saw } = await live(t,
      () => fileWatcher.watch(isRoot ? [root, link] : root, watcherOptions(false)), [root, link]);
    retarget('later');
    await saw('unlinkDir', link);
    assert.deepEqual([...watcher.trees.keys()], [root], 'the old target is released');
    // Still missing after a retry, then retargeted to another missing directory.
    await delay(1200);
    retarget('latest');
    await delay(1200);
    fs.mkdirSync(path.join(outside, 'latest'));
    fs.writeFileSync(path.join(outside, 'latest', 'a.jsonl'), 'x');
    await saw('add', path.join(link, 'a.jsonl'));
    assert.deepEqual([...watcher.trees.keys()], [root, link]);
    assert.equal(watcher.missing.size, 0);

    // Waiting ends with the link itself, or with the watcher.
    events.length = 0;
    retarget('later');
    await saw('unlinkDir', link);
    assert.equal(watcher.missing.size, 1);
    if (!isRoot) {
      fs.unlinkSync(link);
      await until(() => watcher.missing.size === 0, 'the end of the wait');
    }
    await watcher.close();
    assert.equal(watcher.missing.size, 0);
  });
}

test('a directory replaced by an excluded link is dropped', macOnly, async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  const excludesLinks = (/** @type {string} */ file) => path.basename(file) === 'discovery'
    && fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  const linked = path.join(root, 'discovery');
  const permitted = path.join(root, 'lane');
  for (const dir of [linked, permitted]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'a.jsonl'), 'x');
  }
  const { watcher, events, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false, excludesLinks)), [root]);
  // Linking to the moved directory keeps the inode that stat() reports.
  for (const dir of [linked, permitted]) {
    const moved = path.join(outside, path.basename(dir));
    fs.renameSync(dir, moved);
    fs.symlinkSync(moved, dir);
  }
  await saw('unlinkDir', linked);
  await until(() => watcher.trees.size === 2, 'the permitted link');
  fs.writeFileSync(path.join(outside, 'discovery', 'b.jsonl'), 'x');
  fs.writeFileSync(path.join(outside, 'lane', 'b.jsonl'), 'x');
  let next = 0;
  await until(() => {
    if (performance.now() > next) { fs.appendFileSync(path.join(outside, 'lane', 'b.jsonl'), 'x'); next = performance.now() + 1500; }
    return events.some((entry) => entry.endsWith(path.join(permitted, 'b.jsonl')));
  }, 'an event through the permitted link');
  await delay(700);
  assert.equal(events.some((entry) => entry.endsWith(path.join(linked, 'b.jsonl'))), false);
  assert.equal(watcher.getWatched()[linked], undefined);
});

test('a file replaced while its watch is attached still reports open writes', macOnly, async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'session.jsonl');
  const staged = path.join(tempDir(t), 'staged');
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(staged, 'replacement');
  const nativeWatch = fs.watch;
  t.mock.method(fs, 'watch', (/** @type {any[]} */ ...args) => {
    const watcher = Reflect.apply(nativeWatch, fs, args);
    if (args[0] === file && fs.existsSync(staged)) fs.renameSync(staged, file);
    return watcher;
  });
  const { events, saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root]);
  await delay(1000);
  events.length = 0;
  const fd = fs.openSync(file, 'a');
  t.after(() => fs.closeSync(fd));
  fs.writeSync(fd, 'more');
  await saw('change', file);
});

test('a root that is removed and recreated keeps reporting', macOnly, async (t) => {
  const base = tempDir(t);
  const root = path.join(base, 'sessions');
  fs.mkdirSync(root);
  const { saw } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root]);
  fs.rmSync(root, { recursive: true });
  await saw('unlinkDir', root);
  const file = path.join(root, 'day', 'new.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  await saw('add', file);
});

test('a root that disappears before discovery is picked up when it returns', macOnly, async (t) => {
  const base = tempDir(t);
  const missing = path.join(base, 'sessions');
  const dangling = path.join(base, 'linked');
  const target = path.join(base, 'target');
  fs.mkdirSync(missing);
  fs.symlinkSync(target, dangling);
  const watcher = fileWatcher.watch([missing, dangling], watcherOptions(false));
  t.after(() => watcher.close());
  fs.rmdirSync(missing);
  /** @type {string[]} */
  const events = [];
  watcher.on('all', (/** @type {string} */ event, /** @type {string} */ file) => events.push(`${event} ${file}`));
  await new Promise((resolve) => { watcher.once('ready', () => resolve(undefined)); });
  for (const dir of [missing, target]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'new.jsonl'), 'x');
  }
  for (const root of [missing, dangling]) {
    await until(() => events.includes(`add ${path.join(root, 'new.jsonl')}`), `the return of ${path.basename(root)}`);
  }
});

test('closing releases every watch and silences pending events', macOnly, async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t);
  fs.symlinkSync(outside, path.join(root, 'link'));
  for (let index = 0; index < 50; index += 1) fs.writeFileSync(path.join(outside, `${index}.jsonl`), 'x');
  /** @type {Set<fs.FSWatcher>} */
  const open = new Set();
  const nativeWatch = fs.watch;
  t.mock.method(fs, 'watch', (/** @type {any[]} */ ...args) => {
    const watcher = Reflect.apply(nativeWatch, fs, args);
    open.add(watcher);
    watcher.on('close', () => open.delete(watcher));
    return watcher;
  });
  const { watcher, events } = await live(t, () => fileWatcher.watch(root, watcherOptions(false)), [root]);
  assert.equal(open.size, 52);
  fs.appendFileSync(path.join(outside, '1.jsonl'), 'y');
  fs.rmSync(path.join(outside, '2.jsonl'));
  await until(() => watcher.pendingWrites.size && watcher.pendingUnlinks.size, 'pending events');
  const closing = watcher.close();
  assert.equal(watcher.close(), closing);
  await closing;
  await delay(700);
  assert.deepEqual(events, []);
  assert.equal(open.size, 0);

  // Closed before discovery starts.
  await fileWatcher.watch(root, watcherOptions(false)).close();
  assert.equal(open.size, 0);

  // Closed while waiting for a missing root.
  const missing = path.join(root, 'missing');
  const waiting = fileWatcher.watch(missing, watcherOptions(false));
  await new Promise((resolve) => { waiting.once('ready', () => resolve(undefined)); });
  await waiting.close();
  fs.mkdirSync(missing);
  await delay(1200);
  assert.equal(open.size, 0);
});

test('a refused directory stream is not reported as descriptor exhaustion', macOnly, async (t) => {
  const root = tempDir(t);
  for (const name of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, name), 'x');
  const nativeWatch = fs.watch;
  const emfile = () => Object.assign(new Error('EMFILE: too many open files, watch'), { code: 'EMFILE' });
  for (const refused of ['stream', 'file']) {
    const mock = t.mock.method(fs, 'watch', (/** @type {any[]} */ ...args) => {
      const recursive = Boolean(args[1]?.recursive);
      if (refused === 'file' && !recursive) throw emfile();
      const watcher = Reflect.apply(nativeWatch, fs, args);
      if (refused === 'stream' && recursive) setTimeout(() => watcher.emit('error', emfile()), 100);
      return watcher;
    });
    /** @type {any[]} */
    const errors = [];
    const watcher = fileWatcher.watch(root, watcherOptions(false));
    watcher.on('error', (/** @type {any} */ error) => errors.push(error));
    await until(() => errors.length, 'the refusal');
    await delay(50);
    await watcher.close();
    mock.mock.restore();
    assert.deepEqual(errors.map(({ code, directoryWatches, fileWatches }) => ({ code, directoryWatches, fileWatches })),
      [refused === 'stream'
        ? { code: 'FSEVENTS_LIMIT', directoryWatches: 1, fileWatches: 3 }
        : { code: 'EMFILE', directoryWatches: 1, fileWatches: 0 }]);
    assert.ok(WATCH_DESCRIPTOR_ERROR_CODES.has(errors[0].code), 'both still select polling');
  }
});

test('polling on macOS stays on chokidar', macOnly, async (t) => {
  const watcher = fileWatcher.watch(tempDir(t), watcherOptions(true));
  t.after(() => watcher.close());
  assert.ok(watcher instanceof require('chokidar-macos').FSWatcher);
});
