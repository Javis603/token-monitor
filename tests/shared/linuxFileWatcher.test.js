'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { watch, LINUX_WATCH_FAILED } = require('../../src/shared/linuxFileWatcher');
const fileWatcher = require('../../src/shared/fileWatcher');
const { activityWatchIgnored } = require('../../src/shared/sessionActivityWatch');
const {
  openWatch,
  watchIgnoreMatcher,
  WATCH_DESCRIPTOR_ERROR_CODES
} = require('../../src/shared/watchPolicy');
const { installSourceEnvGuard, SOURCE_ENV_KEYS } = require('../helpers/sourceEnv');

installSourceEnvGuard(test, [...SOURCE_ENV_KEYS, 'CHOKIDAR_USEPOLLING', 'TOKEN_MONITOR_WATCH_POLLING']);

function fixture(t) {
  const home = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tm-linux-watch-'));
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

// Drive non-recursive inotify notifications independently of the host OS.
// Everything except fs.watch (including discovery and filters) is real.
function streams(t) {
  const open = new Map();
  t.mock.method(fs, 'watch', (dir, options, notify) => {
    assert.notEqual(options.recursive, true);
    const stream = new EventEmitter();
    stream.close = () => {
      if (open.get(dir) === stream) open.delete(dir);
    };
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

test('vanishing WALs and burst writes never enumerate siblings', async t => {
  const root = fixture(t);
  const dir = path.join(root, 'conversations');
  fs.mkdirSync(dir);
  const db = path.join(dir, 'chat.db');
  fs.writeFileSync(db, 'old');
  const open = streams(t);
  const { events } = await start(t, root);
  assert.equal(open.size, 2);
  const { notify } = open.get(dir);
  const reads = t.mock.method(fs, 'readdirSync');
  const stats = t.mock.method(fs, 'lstatSync');
  for (let i = 0; i < 500; i++) {
    notify('rename', 'chat.db-wal');
    notify('rename', 'ephemeral.db-wal');
    notify('change', 'chat.db');
  }
  await until(() => events.length);
  assert.deepEqual(events, [['change', db]]);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(stats.mock.calls.filter(call => call.arguments[0].endsWith('chat.db-wal')).length, 1);
  assert.equal(stats.mock.calls.filter(call => call.arguments[0].endsWith('ephemeral.db-wal')).length, 1);
});

test('pruned subdirectories never allocate fs.watch handles or get enumerated', async t => {
  const root = fixture(t);
  const kept = path.join(root, 'sessions');
  const pruned = path.join(root, 'node_modules', 'pkg');
  fs.mkdirSync(kept, { recursive: true });
  fs.mkdirSync(pruned, { recursive: true });
  fs.writeFileSync(path.join(pruned, 'index.js'), '');
  const open = streams(t);
  await start(t, root, { ignored: file => path.basename(file) === 'node_modules' });
  assert.deepEqual([...open.keys()].sort(), [root, kept].sort());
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
    if (dir === nested && count === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(dir);
  });
  const { watcher, events } = await start(t, root);
  await until(() => attempts.has(nested));
  open.get(root).notify('rename', 'nested');
  await until(() => watcher.getWatched()[nested]?.includes('chat.db-wal'));
  fs.appendFileSync(wal, 'more');
  open.get(nested).notify('change', 'chat.db-wal');
  await until(() => events.some(([event, file]) => event === 'change' && file === wal));
  assert.equal(attempts.get(nested), 2);
  assert.equal(attempts.get(healthy), 1);
});

test('unreadable non-root watch errors retry without failing the whole watcher', async t => {
  const root = fixture(t);
  const locked = path.join(root, 'locked');
  fs.mkdirSync(locked);
  const realWatch = new Map();
  let lockedAttempts = 0;
  t.mock.method(fs, 'watch', (dir, _options, notify) => {
    if (dir === locked && ++lockedAttempts === 1) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    const stream = new EventEmitter();
    stream.close = () => { if (realWatch.get(dir) === stream) realWatch.delete(dir); };
    stream.notify = notify;
    realWatch.set(dir, stream);
    return stream;
  });
  const watcher = watch(root);
  const errors = [];
  watcher.on('error', err => errors.push(err));
  t.after(() => watcher.close());
  await once(watcher, 'ready');
  assert.equal(errors.length, 0);
  await until(() => realWatch.has(locked));
  assert.equal(lockedAttempts, 2);
});

test('post-ready unreadable directory emits addDir once attachment recovers', async t => {
  const root = fixture(t);
  const locked = path.join(root, 'late-locked');
  const open = new Map();
  let lockedAttempts = 0;
  t.mock.method(fs, 'watch', (dir, _options, notify) => {
    if (dir === locked && ++lockedAttempts === 1) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    const stream = new EventEmitter();
    stream.close = () => { if (open.get(dir) === stream) open.delete(dir); };
    stream.notify = notify;
    open.set(dir, stream);
    return stream;
  });
  const { events } = await start(t, root);
  fs.mkdirSync(locked);
  open.get(root).notify('rename', 'late-locked');
  await until(() => events.some(([event, file]) => event === 'addDir' && file === locked));
  assert.equal(events.filter(([event, file]) => event === 'addDir' && file === locked).length, 1);
  assert.equal(lockedAttempts, 2);
});

test('transient non-root lstat EACCES retries until readable and clears unread', async t => {
  const root = fixture(t);
  const file = path.join(root, 'late.jsonl');
  const open = streams(t);
  const { watcher, events } = await start(t, root);
  const origLstat = fs.lstatSync;
  let attempts = 0;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (target === file && ++attempts === 1) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return origLstat(target, ...args);
  });
  fs.writeFileSync(file, 'hello\n');
  open.get(root).notify('rename', 'late.jsonl');
  await until(() => watcher.unread.has(file));
  await until(() => events.some(([event, f]) => event === 'add' && f === file));
  assert.equal(watcher.unread.has(file), false);
});

test('writes arriving to an already-discovered file before ready reach openWatch startup replay', async t => {
  const root = fixture(t);
  const file = path.join(root, 'old.jsonl');
  fs.writeFileSync(file, 'initial\n');
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(file, past, past);
  const open = streams(t);
  const watchSinceMs = Date.now() - 1000;
  const replayed = [];
  // Inject a pre-ready write right after the first slice examines `file` (when
  // discovery is still draining another entry before emitting `ready`).
  const slow = path.join(root, 'z-other.jsonl');
  fs.writeFileSync(slow, 'x\n');
  fs.utimesSync(slow, past, past);
  let triggered = false;
  const origLstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (target, ...args) => {
    if (!triggered && target === slow && open.has(root)) {
      triggered = true;
      fs.appendFileSync(file, 'startup-write\n');
      open.get(root).notify('change', 'old.jsonl');
    }
    return origLstat(target, ...args);
  });
  const watcher = openWatch({ watch }, {
    dirs: [root],
    watchSinceMs,
    usePolling: false
  }, (event, f) => replayed.push([event, f]));
  t.after(() => watcher.close());
  await once(watcher, 'ready');
  assert.deepEqual(replayed, [['change', file]]);
});

test('periodic membership check recovers from silent inotify queue overflow without re-statting unchanged siblings', async t => {
  const root = fixture(t);
  const existing = path.join(root, 'existing.db');
  fs.writeFileSync(existing, 'keep');
  const open = streams(t);
  const { watcher, events } = await start(t, root, { reconcileIntervalMs: 60 });
  const reads = t.mock.method(fs, 'readdirSync');
  const stats = t.mock.method(fs, 'lstatSync');

  // While idle (directory metadata unchanged), periodic checks must not re-read.
  await delay(150);
  assert.equal(reads.mock.callCount(), 0);

  // Simulate silent IN_Q_OVERFLOW: create a new subdirectory and file WITHOUT
  // delivering any fs.watch notification.
  const missedDir = path.join(root, 'missed-subdir');
  const missedFile = path.join(missedDir, 'session.jsonl');
  fs.mkdirSync(missedDir);
  fs.writeFileSync(missedFile, 'data\n');

  await until(() => events.some(([event, f]) => event === 'addDir' && f === missedDir)
    && events.some(([event, f]) => event === 'add' && f === missedFile));
  assert.ok(open.has(missedDir), 'recovered subdirectory must acquire its own fs.watch');
  assert.equal(stats.mock.calls.some(call => call.arguments[0] === existing), false,
    'unchanged siblings must not be re-statted during membership reconciliation');
  assert.equal(watcher.getWatched()[missedDir]?.includes('session.jsonl'), true);
});

test('replaced target parent directory reattaches shared file-symlink watch to new inode',
  { skip: process.platform === 'win32' }, async t => {
    const base = fixture(t);
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    const outsideOld = path.join(base, 'outside-old');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    const target = path.join(outside, 'a.jsonl');
    const link = path.join(root, 'link-a.jsonl');
    fs.writeFileSync(target, 'v1\n');
    fs.symlinkSync(target, link, 'file');

    const open = streams(t);
    const { watcher, events } = await start(t, root);
    const oldStream = open.get(outside);
    assert.ok(oldStream);

    // Rename `/outside` away and create a replacement `/outside` with the same path.
    fs.renameSync(outside, outsideOld);
    fs.mkdirSync(outside);
    fs.writeFileSync(target, 'v2\n');
    oldStream.notify('rename', 'outside');

    await until(() => open.get(outside) && open.get(outside) !== oldStream);
    const newStream = open.get(outside);
    assert.notEqual(newStream, oldStream);

    // Stop the 1s retry timer and drain pending work so this assertion proves
    // the replacement directory watch callback itself delivers the write.
    clearInterval(watcher.retry);
    await delay(30);
    const before = events.filter(([event, f]) => event === 'change' && f === link).length;
    fs.appendFileSync(target, 'v3\n');
    newStream.notify('change', 'a.jsonl');
    await until(() => events.filter(([event, f]) => event === 'change' && f === link).length === before + 1);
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

test('overflow rescans only the affected directory once and reconciles nested changes', async t => {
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

test('write stability coalesces changes, cancels transient adds and stops cleanly on close', async t => {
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

test('IN_DELETE_SELF / IN_MOVE_SELF basename rename checks dir without rescanning siblings', async t => {
  const base = fixture(t);
  const root = path.join(base, 'watched');
  fs.mkdirSync(root);
  const sameNameChild = path.join(root, 'watched');
  const sibling = path.join(root, 'sibling.db');
  fs.writeFileSync(sibling, 'a');
  const open = streams(t);
  const { events } = await start(t, root);
  const reads = t.mock.method(fs, 'readdirSync');
  fs.writeFileSync(sameNameChild, 'child');
  open.get(root).notify('rename', 'watched');
  await until(() => events.some(([event, file]) => event === 'add' && file === sameNameChild));
  assert.equal(reads.mock.callCount(), 0);
  // Deleting the watched root triggers self-removal via the same basename notification.
  const rootStream = open.get(root);
  fs.rmSync(root, { recursive: true });
  rootStream.notify('rename', 'watched');
  await until(() => open.size === 0);
  assert.equal(events.at(-1)[0], 'unlinkDir');
});

test('a self-rename with unchanged directory identity replaces the stream and reconciles children', async t => {
  const root = fixture(t);
  const oldFile = path.join(root, 'old.jsonl');
  const newFile = path.join(root, 'new.jsonl');
  fs.writeFileSync(oldFile, 'old');
  const open = streams(t);
  const { events } = await start(t, root, { reconcileIntervalMs: 0 });
  const old = open.get(root);
  // Keep even the birth timestamp identical to exercise coarse filesystem clocks.
  fs.unlinkSync(oldFile);
  fs.writeFileSync(newFile, 'new');
  old.notify('rename', path.basename(root));
  await until(() => events.length >= 2);
  assert.deepEqual(events, [['unlink', oldFile], ['add', newFile]]);
  assert.notEqual(open.get(root), old);
  open.get(root).notify('change', 'new.jsonl');
  await until(() => events.length >= 3);
  assert.deepEqual(events[2], ['change', newFile]);
});

test('permission errors during root discovery and streaming recover independently', async t => {
  const locked = fixture(t);
  const healthy = fixture(t);
  const open = streams(t);
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  const lstat = fs.lstatSync;
  let deny = true;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === locked && deny) throw denied;
    return lstat(file, ...args);
  });
  const { watcher } = await start(t, [locked, healthy]);
  const live = open.get(healthy);
  assert.ok(live);
  assert.ok(watcher.unread.has(locked));
  deny = false;
  await until(() => open.has(locked));
  open.get(locked).emit('error', denied);
  assert.ok(watcher.unread.has(locked));
  await until(() => open.has(locked));
  assert.equal(open.get(healthy), live);
  assert.equal(watcher.unread.size, 0);
});

test('a missing root is discovered and fatal stream errors report code and watch count once', async t => {
  const root = path.join(fixture(t), 'new');
  const open = streams(t);
  const { watcher, events } = await start(t, root);
  assert.equal(open.size, 0);
  fs.mkdirSync(root);
  await until(() => open.has(root));
  const old = open.get(root);
  fs.rmdirSync(root);
  old.emit('error', Object.assign(new Error('deleted'), { code: 'ENOENT' }));
  assert.equal(open.size, 0);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'new.db'), 'x');
  await until(() => events.some(([event]) => event === 'add'));
  assert.notEqual(old, open.get(root));
  assert.deepEqual(events.map(([event]) => event), ['addDir', 'unlinkDir', 'addDir', 'add']);

  const errors = [];
  watcher.on('error', err => errors.push(err));
  open.get(root).emit('error', Object.assign(new Error('watch limit'), { code: 'ENOSPC' }));
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'ENOSPC');
  assert.equal(errors[0].directoryWatches, 0);
  assert.ok(WATCH_DESCRIPTOR_ERROR_CODES.has(errors[0].code));
  assert.ok(WATCH_DESCRIPTOR_ERROR_CODES.has(LINUX_WATCH_FAILED));
});

test('directory symlinks follow targets, preserve aliases, reject cycles and clean up dangling descendants',
  { skip: process.platform === 'win32' }, async t => {
    const root = fixture(t);
    const target = fixture(t);
    const link = path.join(root, 'alias');
    fs.symlinkSync(target, link, 'dir');
    fs.symlinkSync(root, path.join(target, 'loop'), 'dir');
    fs.symlinkSync(path.join(target, 'missing-target'), path.join(target, 'dangling'), 'dir');
    const open = streams(t);
    const { watcher, events } = await start(t, root);
    assert.equal(open.size, 2);
    assert.ok(watcher.links.has(path.join(link, 'dangling')));
    fs.writeFileSync(path.join(target, 'file.db'), 'x');
    open.get(target).notify('rename', 'file.db');
    await until(() => events.length);
    assert.deepEqual(events, [['add', path.join(link, 'file.db')]]);
    fs.unlinkSync(link);
    open.get(root).notify('rename', 'alias');
    await until(() => open.size === 1);
    assert.equal(watcher.links.has(path.join(link, 'dangling')), false);
  });

test('file symlinks share target parent watches, report target writes/unlinks and recover on recreate',
  { skip: process.platform === 'win32' }, async t => {
    const root = fixture(t);
    const outside = fixture(t);
    const targetA = path.join(outside, 'a.jsonl');
    const targetB = path.join(outside, 'b.jsonl');
    const linkA = path.join(root, 'link-a.jsonl');
    const linkB = path.join(root, 'link-b.jsonl');
    fs.writeFileSync(targetA, '1\n');
    fs.writeFileSync(targetB, '2\n');
    fs.symlinkSync(targetA, linkA, 'file');
    fs.symlinkSync(targetB, linkB, 'file');
    const open = streams(t);
    const { events } = await start(t, root);
    // Two file symlinks pointing into the same target dir share one target watch.
    assert.deepEqual([...open.keys()].sort(), [root, outside].sort());

    fs.appendFileSync(targetA, 'more\n');
    open.get(outside).notify('change', 'a.jsonl');
    await until(() => events.some(([event, file]) => event === 'change' && file === linkA));

    fs.unlinkSync(targetA);
    open.get(outside).notify('rename', 'a.jsonl');
    await until(() => events.some(([event, file]) => event === 'unlink' && file === linkA));
    // linkB still references `outside`, so its watch stays open.
    assert.ok(open.has(outside));

    // Recreating targetA makes dangling linkA live again.
    fs.writeFileSync(targetA, 'back\n');
    await until(() => events.some(([event, file]) => event === 'add' && file === linkA));

    // Replacing a file symlink with a regular file releases its target watch.
    fs.unlinkSync(linkA);
    fs.writeFileSync(linkA, 'regular\n');
    open.get(root).notify('rename', 'link-a.jsonl');
    await until(() => events.filter(([event, file]) => event === 'change' && file === linkA).length >= 2);
    assert.ok(open.has(outside));

    // Removing the remaining symlink releases the shared target parent watch.
    fs.unlinkSync(linkB);
    open.get(root).notify('rename', 'link-b.jsonl');
    await until(() => !open.has(outside));
  });

test('a directory replaced by an excluded symlink is dropped and emits unlinkDir',
  { skip: process.platform === 'win32' }, async t => {
    const root = fixture(t);
    const outside = fixture(t);
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    const open = streams(t);
    const { events } = await start(t, root, {
      ignored: (_file, stats) => Boolean(stats?.isSymbolicLink?.())
    });
    assert.equal(open.size, 2);
    fs.rmdirSync(sub);
    fs.symlinkSync(outside, sub, 'dir');
    open.get(root).notify('rename', 'sub');
    await until(() => events.some(([event, file]) => event === 'unlinkDir' && file === sub));
    assert.equal(open.size, 1);
  });

test('watchIgnoreMatcher and activityWatchIgnored reuse stats in pruneSqliteShm without fs.statSync', t => {
  const home = fixture(t);
  const convDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });
  const shmFile = path.join(convDir, 'session.db-shm');
  fs.writeFileSync(shmFile, '');
  const shmRealDir = path.join(convDir, 'dir.db-shm');
  fs.mkdirSync(shmRealDir);

  const matcher = watchIgnoreMatcher('antigravity', { homeDir: home, env: {}, orcaUserDataDirs: [] });
  const wrapped = activityWatchIgnored(matcher, [convDir], [{
    dir: path.join(home, '.claude', 'sessions'),
    target: path.join(home, '.claude', 'sessions'),
    kind: 'pid-registry',
    clients: ['claude']
  }]);

  const fileLstat = fs.lstatSync(shmFile);
  const dirLstat = fs.lstatSync(shmRealDir);
  const statCalls = t.mock.method(fs, 'statSync');

  assert.equal(matcher(shmFile, fileLstat), true);
  assert.equal(wrapped(shmFile, fileLstat), true);
  assert.equal(matcher(shmRealDir, dirLstat), false);
  assert.equal(wrapped(shmRealDir, dirLstat), false);
  assert.equal(statCalls.mock.callCount(), 0);

  if (process.platform !== 'win32') {
    const targetDir = path.join(home, 'shm-target-dir');
    fs.mkdirSync(targetDir);
    const shmLink = path.join(convDir, 'link.db-shm');
    fs.symlinkSync(targetDir, shmLink, 'dir');
    const linkLstat = fs.lstatSync(shmLink);
    // Symlink stats fall back to statSync so a symlinked directory is preserved.
    assert.equal(wrapped(shmLink, linkLstat), false);
    assert.equal(statCalls.mock.callCount(), 1);
  }
});

test('Linux dispatch keeps polling on chokidar and handles open WAL writes and transient WAL storms with zero directory rereads',
  { skip: process.platform !== 'linux', timeout: 30000 }, async t => {
    const root = fixture(t);
    const polling = openWatch(fileWatcher, { dirs: [root], usePolling: true });
    assert.ok(polling instanceof require('chokidar').FSWatcher);
    await polling.close();

    const conv = path.join(root, '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(conv, { recursive: true });
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(conv, `s-${i}.db`), 'db');
    const activeWal = path.join(conv, 's-0.db-wal');
    fs.writeFileSync(activeWal, 'frame');

    const watcher = openWatch(fileWatcher, {
      dirs: [path.dirname(conv), conv],
      clients: 'antigravity',
      homeDir: root,
      env: {},
      orcaUserDataDirs: []
    });
    t.after(() => watcher.close());
    await once(watcher, 'ready');

    const reads = t.mock.method(fs, 'readdirSync');

    // Burst 100 transient 0-byte WAL/SHM pairs (modeling read-only SQLite scans).
    for (let i = 1; i <= 100; i++) {
      const wal = path.join(conv, `s-${i}.db-wal`);
      const shm = path.join(conv, `s-${i}.db-shm`);
      fs.writeFileSync(wal, '');
      fs.writeFileSync(shm, '');
      fs.unlinkSync(wal);
      fs.unlinkSync(shm);
    }

    // Open-handle WAL write still delivers immediately via inotify IN_MODIFY.
    const fd = fs.openSync(activeWal, 'a');
    try {
      const observed = once(watcher, 'change', { signal: t.signal });
      fs.writeSync(fd, 'more-wal-frames');
      assert.equal((await observed)[0], activeWal);
    } finally {
      fs.closeSync(fd);
    }

    assert.equal(reads.mock.callCount(), 0, 'transient WAL churn must not re-enumerate the directory');
  });
