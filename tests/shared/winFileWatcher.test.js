'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { watch, keyOf } = require('../../src/shared/winFileWatcher');
const fileWatcher = require('../../src/shared/fileWatcher');
const { openWatch, watchPathsForClients, clientsForWatchPath, WATCH_DESCRIPTOR_ERROR_CODES } = require('../../src/shared/watchPolicy');
const { installSourceEnvGuard, SOURCE_ENV_KEYS } = require('../helpers/sourceEnv');

installSourceEnvGuard(test, [...SOURCE_ENV_KEYS, 'CHOKIDAR_USEPOLLING', 'TOKEN_MONITOR_WATCH_POLLING']);

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-win-watch-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }));
  return home;
}

async function until(condition) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, String(condition));
    await delay(15);
  }
}

// Drive ReadDirectoryChangesW notifications independently of the host OS.
// Everything except fs.watch (including discovery and the filters) is real.
function streams(t) {
  const open = new Map();
  t.mock.method(fs, 'watch', (dir, options, notify) => {
    assert.equal(options.recursive, true);
    assert.equal(open.has(dir), false);
    const stream = new EventEmitter();
    stream.close = () => open.delete(dir);
    stream.notify = notify;
    open.set(dir, stream);
    return stream;
  });
  return open;
}

async function start(t, root, options) {
  const watcher = watch(root, options);
  const events = [];
  watcher.on('all', (event, file) => events.push([event, file]));
  t.after(() => watcher.close());
  await once(watcher, 'ready');
  assert.deepEqual(events, []);
  return { watcher, events };
}

test('Windows keys fold drive, UNC, separator and casing variations only for comparison', () => {
  assert.equal(keyOf('c:/Home/DBs/./Chat.db'), keyOf('C:\\HOME\\dbs\\chat.DB'));
  assert.equal(keyOf('//server/share/logs'), keyOf('\\\\SERVER\\share\\LOGS'));
  assert.notEqual(keyOf('C:/a'), keyOf('D:/a'));
});

test('openWatch collapses Antigravity subscriptions without losing policy or attribution', t => {
  const homeDir = fixture(t);
  const parent = path.join(homeDir, '.gemini', 'antigravity-cli');
  const child = path.join(parent, 'conversations');
  fs.mkdirSync(child, { recursive: true });
  const options = { clients: 'antigravity', homeDir, env: {}, orcaUserDataDirs: [] };
  const dirs = watchPathsForClients(options.clients, options);
  assert.ok(dirs.includes(child) && dirs.includes(parent));
  const db = path.join(child, 'Chat.db');
  for (const usePolling of [false, true]) {
    openWatch({ watch(roots, { ignored }) {
      assert.deepEqual(roots, [parent]);
      assert.equal(ignored(db), false);
      assert.equal(ignored(db + '-shm'), true);
      assert.equal(ignored(path.join(parent, 'conversation_summaries.db-wal')), false);
      assert.equal(ignored(path.join(parent, 'noise')), true);
    } }, { ...options, dirs, usePolling });
  }
  assert.deepEqual(clientsForWatchPath(db, { antigravity: dirs }), ['antigravity']);
  assert.ok(dirs.includes(child));
});

test('a pruned intermediate directory keeps the explicit child subscription', t => {
  const homeDir = fixture(t);
  const parent = path.join(homeDir, 'custom');
  const child = path.join(parent, 'node_modules', 'sessions');
  fs.mkdirSync(child, { recursive: true });
  const sibling = parent + '-other';
  openWatch({ watch(roots, { ignored }) {
    assert.deepEqual(roots, [child, sibling, parent]);
    assert.equal(ignored(path.dirname(child)), true);
    assert.equal(ignored(child), false);
  } }, { dirs: [child, sibling, parent, parent], clients: 'claude', homeDir,
    customScanPaths: { claude: [parent, child] } });
});

test('vanishing WALs and directory bursts never enumerate siblings', async t => {
  const root = fixture(t);
  const dir = path.join(root, 'history');
  fs.mkdirSync(dir);
  const db = path.join(dir, 'Chat.db');
  fs.writeFileSync(db, 'old');
  const open = streams(t);
  const { events } = await start(t, root);
  assert.equal(open.size, 1);
  const { notify } = open.get(root);
  const reads = t.mock.method(fs, 'readdirSync');
  const stats = t.mock.method(fs, 'lstatSync');
  for (let i = 0; i < 500; i++) {
    notify('rename', 'history/Chat.db-wal');
    notify('change', 'history');
    notify('change', 'history/Chat.db');
  }
  await until(() => events.length);
  assert.deepEqual(events, [['change', db]]);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(stats.mock.calls.filter(call => call.arguments[0].endsWith('-wal')).length, 1);
});

test('directory discovery retries failed listings without rereading healthy siblings', async t => {
  const root = fixture(t);
  const nested = path.join(root, 'nested');
  const healthy = path.join(root, 'healthy');
  fs.mkdirSync(nested);
  fs.mkdirSync(healthy);
  const wal = path.join(nested, 'chat.db-wal');
  fs.writeFileSync(wal, 'frame');
  const open = streams(t);
  const read = fs.readdirSync;
  const attempts = new Map();
  t.mock.method(fs, 'readdirSync', dir => {
    const count = (attempts.get(dir) || 0) + 1;
    attempts.set(dir, count);
    if (dir !== healthy && count === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(dir);
  });
  const { watcher, events } = await start(t, root);
  // No root event is required. A nested directory notification can also
  // recover discovery before the next retry probe.
  await until(() => attempts.has(nested));
  open.get(root).notify('change', 'nested');
  await until(() => watcher.getWatched()[nested]?.includes('chat.db-wal'));
  fs.appendFileSync(wal, 'more');
  await until(() => events.some(([event, file]) => event === 'change' && file === wal));
  assert.equal(attempts.get(root), 2);
  assert.equal(attempts.get(nested), 2);
  assert.equal(attempts.get(healthy), 1);
});

test('a failed stability stat keeps the original event until recovery or close', async t => {
  const root = fixture(t);
  const file = path.join(root, 'session.jsonl');
  const open = streams(t);
  const { watcher, events } = await start(t, root, { awaitWriteFinish: { stabilityThreshold: 40 } });
  const stat = fs.statSync;
  let attempts = 0;
  t.mock.method(fs, 'statSync', (name, ...args) => {
    if (name === file && ++attempts !== 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return stat(name, ...args);
  });
  fs.writeFileSync(file, 'x');
  const { notify } = open.get(root);
  notify('rename', path.basename(file));
  await until(() => events.length);
  assert.deepEqual(events, [['add', file]]);
  fs.appendFileSync(file, 'y');
  notify('change', path.basename(file));
  await until(() => attempts >= 3);
  await watcher.close();
  const closedAt = attempts;
  await delay(120);
  assert.equal(attempts, closedAt);
  assert.equal(events.length, 1);
});

test('absolute notifications map real children back to the watched directory link', async t => {
  const root = fixture(t);
  const target = fixture(t);
  const link = path.join(root, 'alias');
  fs.symlinkSync(target, link, 'junction');
  const open = streams(t);
  const { events } = await start(t, root);
  const { notify } = open.get(target);
  fs.writeFileSync(path.join(root, 'outside.db'), 'x');
  notify('rename', path.join(root, 'outside.db'));
  for (const name of ['first.db', 'second.db']) {
    const file = path.join(target, name);
    fs.writeFileSync(file, 'x');
    notify('rename', name === 'first.db' ? file : path.toNamespacedPath(file));
  }
  await until(() => events.length >= 2);
  assert.deepEqual(events, [['add', path.join(link, 'first.db')], ['add', path.join(link, 'second.db')]]);
});

test('overflow rescans just the affected tree once and reconciles nested changes', async t => {
  const root = fixture(t);
  const other = fixture(t);
  const dir = path.join(root, 'dir');
  fs.mkdirSync(dir);
  const [gone, changed, added] = ['a', 'b', 'c'].map(name => path.join(dir, name));
  fs.writeFileSync(gone, 'x');
  fs.writeFileSync(changed, 'x');
  const open = streams(t);
  const { events } = await start(t, [root, other]);
  const reads = t.mock.method(fs, 'readdirSync');
  fs.unlinkSync(gone);
  fs.appendFileSync(changed, 'y');
  fs.writeFileSync(added, 'z');
  for (let i = 0; i < 30; i++) open.get(root).notify('rename', null);
  await until(() => events.length === 3);
  assert.deepEqual(events.sort(), [['add', added], ['change', changed], ['unlink', gone]]);
  assert.deepEqual(reads.mock.calls.map(call => call.arguments[0]), [root, dir]);
});

test('write stability coalesces changes, cancels transient adds and stops on close', async t => {
  const root = fixture(t);
  const open = streams(t);
  const { watcher, events } = await start(t, root, { awaitWriteFinish: { stabilityThreshold: 150 } });
  const { notify } = open.get(root);
  const file = path.join(root, 'active.db-wal');
  const temp = path.join(root, 'temp.db-wal');
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(temp, '');
  notify('rename', 'active.db-wal');
  notify('rename', 'temp.db-wal');
  await until(() => watcher.getWatched()[root].length === 2);
  fs.unlinkSync(temp);
  notify('rename', 'temp.db-wal');
  fs.appendFileSync(file, 'y');
  notify('change', 'active.db-wal');
  await until(() => events.length);
  assert.deepEqual(events, [['add', file]]);
  notify('change', 'active.db-wal');
  notify('change', null);
  await delay(30);
  const closing = watcher.close();
  assert.equal(watcher.close(), closing);
  await closing;
  notify('change', 'active.db-wal');
  await delay(200);
  assert.equal(open.size, 0);
  assert.deepEqual(events, [['add', file]]);
  assert.deepEqual(watcher.getWatched(), {});
});

test('a silent open WAL grows without polling databases or rereading the directory', async t => {
  const root = fixture(t);
  const db = path.join(root, 'chat.db');
  const wal = db + '-wal';
  fs.writeFileSync(db, 'db');
  fs.writeFileSync(wal, 'frame');
  const open = streams(t);
  const { events } = await start(t, root);
  const reads = t.mock.method(fs, 'readdirSync');
  const stats = t.mock.method(fs, 'lstatSync');
  fs.appendFileSync(wal, 'more');
  await until(() => events.length);
  assert.deepEqual(events, [['change', wal]]);
  assert.equal(stats.mock.calls.some(call => call.arguments[0] === db), false);
  assert.equal(reads.mock.callCount(), 0);
  fs.rmSync(root, { recursive: true });
  const { notify } = open.get(root);
  for (let i = 0; i < 100; i++) notify('rename', path.toNamespacedPath(root));
  await until(() => open.size === 0);
  assert.equal(events.at(-1)[0], 'unlinkDir');
});

test('a missing root is discovered and reattached after a delete error', async t => {
  const root = path.join(fixture(t), 'new');
  const open = streams(t);
  const { watcher, events } = await start(t, root);
  assert.equal(open.size, 0);
  fs.mkdirSync(root);
  await until(() => open.has(root));
  const old = open.get(root);
  fs.rmdirSync(root);
  old.emit('error', Object.assign(new Error('deleted'), { code: 'EPERM' }));
  assert.equal(open.size, 0);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'new.db'), 'x');
  await until(() => events.some(([event]) => event === 'add'));
  assert.notEqual(old, open.get(root));
  assert.deepEqual(events.map(([event]) => event), ['addDir', 'unlinkDir', 'addDir', 'add']);
  const error = once(watcher, 'error');
  open.get(root).emit('error', Object.assign(new Error('stream failed'), { code: 'EIO' }));
  assert.ok(WATCH_DESCRIPTOR_ERROR_CODES.has((await error)[0].code));
});

test('directory junctions have their own stream, preserve aliases and reject cycles', async t => {
  const root = fixture(t);
  const target = fixture(t);
  const link = path.join(root, 'alias');
  fs.symlinkSync(target, link, 'junction');
  fs.symlinkSync(root, path.join(target, 'loop'), 'junction');
  const open = streams(t);
  const { events } = await start(t, root);
  assert.equal(open.size, 2);
  fs.writeFileSync(path.join(target, 'file.db'), 'x');
  open.get(target).notify('rename', 'file.db');
  await until(() => events.length);
  assert.deepEqual(events, [['add', path.join(link, 'file.db')]]);
  fs.unlinkSync(link);
  open.get(root).notify('rename', 'alias');
  await until(() => open.size === 1);
});

test('neighbouring NTFS file ids that round to one number stay separate directories', async t => {
  const ids = new Map();
  for (const name of ['statSync', 'lstatSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (file, options) => {
      const stats = real(file, options);
      if (!stats) return stats;
      const key = String(stats.ino);
      if (!ids.has(key)) ids.set(key, (300n << 48n) + BigInt(ids.size));
      const id = ids.get(key);
      stats.ino = typeof stats.ino === 'bigint' ? id : Number(id);
      return stats;
    });
  }
  const root = fixture(t);
  const target = fixture(t);
  fs.symlinkSync(target, path.join(root, 'alias'), 'junction');
  const open = streams(t);
  await start(t, root);
  assert.deepEqual([...open.keys()].sort(), [root, target].sort());
});

test('Windows dispatch keeps polling on chokidar and uses one native handle for open WAL writes',
  { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
    const root = fixture(t);
    const polling = openWatch(fileWatcher, { dirs: [root], usePolling: true });
    assert.ok(polling instanceof require('chokidar').FSWatcher);
    await polling.close();
    const nested = path.join(root, 'Nested');
    fs.mkdirSync(nested);
    const file = path.join(nested, 'Chat.db-wal');
    fs.writeFileSync(file, 'old');
    const handles = t.mock.method(fs, 'watch');
    const watcher = openWatch(fileWatcher, { dirs: [nested.toUpperCase(), root, root.toLowerCase()] });
    t.after(() => watcher.close());
    await once(watcher, 'ready');
    assert.equal(handles.mock.callCount(), 1);
    const fd = fs.openSync(file, 'a');
    try {
      const observed = once(watcher, 'change', { signal: t.signal });
      fs.writeSync(fd, 'more');
      assert.equal((await observed)[0], file);
    } finally { fs.closeSync(fd); }
    fs.renameSync(file, file + '.old');
    fs.unlinkSync(file + '.old');
    fs.renameSync(nested, nested + '.old');
    fs.rmdirSync(nested + '.old');
  });
