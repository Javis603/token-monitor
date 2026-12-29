// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { spawn: realSpawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const vm = require('node:vm');

/** @typedef {import('../../src/electron/linuxDisplayServer').ProcessEnvLike} ProcessEnvLike */
/** @typedef {import('../../src/electron/linuxDisplayServer').PosixFcntl} PosixFcntl */
/** @typedef {import('../../src/electron/linuxDisplayServer').RestoreFds} RestoreFds */
/** @typedef {import('../../src/electron/linuxDisplayServer').DisplayServerOptions} DisplayServerOptions */
/** @typedef {import('../../src/electron/linuxDisplayServer').RelaunchSpawnOptions} RelaunchSpawnOptions */

const {
  shouldUseXWayland,
  startWithXWayland,
  sanitizeAppImageEnv,
  markInheritedFdsCloseOnExec,
  canPositionWindow,
  suppressLinuxSystemContextMenu
} = require('../../src/electron/linuxDisplayServer');

const waylandSession = { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };

test('shouldUseXWayland selects XWayland on a Linux Wayland session', () => {
  assert.equal(shouldUseXWayland({ platform: 'linux', env: waylandSession, argv: [] }), true);
});

test('shouldUseXWayland is inert outside Linux or outside a Wayland session', () => {
  assert.equal(shouldUseXWayland({ platform: 'darwin', env: waylandSession, argv: [] }), false);
  assert.equal(shouldUseXWayland({ platform: 'win32', env: waylandSession, argv: [] }), false);
  // An X11 session never triggered Electron's Wayland default in the first place.
  assert.equal(shouldUseXWayland({ platform: 'linux', env: { DISPLAY: ':0' }, argv: [] }), false);
});

test('shouldUseXWayland keeps native Wayland when no XWayland is reachable', () => {
  // Wayland-only setups (e.g. minimal sway without XWayland) would fail to
  // start at all under --ozone-platform=x11.
  assert.equal(shouldUseXWayland({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-1' }, argv: [] }), false);
});

test('shouldUseXWayland never overrides an explicit --ozone-platform launch switch', () => {
  assert.equal(shouldUseXWayland({ platform: 'linux', env: waylandSession, argv: ['--ozone-platform=wayland'] }), false);
  assert.equal(shouldUseXWayland({ platform: 'linux', env: waylandSession, argv: ['--ozone-platform=x11'] }), false);
  assert.equal(shouldUseXWayland({ platform: 'linux', env: waylandSession, argv: ['--ozone-platform', 'auto'] }), false);
});

/**
 * @param {{
 *   packaged?: boolean,
 *   platform?: NodeJS.Platform,
 *   env?: ProcessEnvLike,
 *   argv?: string[],
 *   spawnError?: Error,
 *   isolateAppImageFds?: () => RestoreFds | null | undefined
 * }} [options]
 */
function launchFixture({
  packaged = false,
  platform = 'linux',
  env = waylandSession,
  argv = ['electron', '.'],
  spawnError,
  isolateAppImageFds = () => () => {}
} = {}) {
  /** @type {Array<unknown[]>} */
  const calls = [];
  const child = Object.assign(new EventEmitter(), {
    unref: () => { calls.push(['unref']); }
  });
  const app = { isPackaged: packaged, exit: (/** @type {number} */ code) => { calls.push(['exit', code]); } };
  startWithXWayland({
    app, platform, env, argv, execPath: '/runtime/electron',
    start: () => calls.push(['start']), warn: (message) => calls.push(['warn', message]),
    isolateAppImageFds,
    spawn: (...args) => { calls.push(['spawn', ...args]); if (spawnError) throw spawnError; return child; }
  });
  return { child, calls };
}

test('packaged launcher waits for spawn before detaching and exiting', () => {
  const { child, calls } = launchFixture({ packaged: true, env: { ...waylandSession, APPIMAGE: '/app/Token Monitor.AppImage' } });
  assert.deepEqual(calls, [['spawn', '/app/Token Monitor.AppImage', ['.', '--ozone-platform=x11'], { detached: true, stdio: 'ignore' }]]);
  child.emit('spawn');
  assert.deepEqual(calls.slice(1), [['unref'], ['exit', 0]]);
});

test('development ignores inherited APPIMAGE and retains the terminal until the child exits', () => {
  const { child, calls } = launchFixture({ env: { ...waylandSession, APPIMAGE: '/foreign.AppImage' } });
  assert.deepEqual(calls, [['spawn', '/runtime/electron', ['.', '--ozone-platform=x11'], { detached: false, stdio: 'inherit' }]]);
  child.emit('spawn');
  assert.equal(calls.length, 1);
  child.emit('exit', 3);
  assert.deepEqual(calls.slice(1), [['exit', 3]]);
});

test('extracted packaged builds without APPIMAGE use their executable', () => {
  const { calls } = launchFixture({ packaged: true });
  assert.equal(calls[0][1], '/runtime/electron');
});

test('asynchronous spawn failure logs and continues normal startup without exiting', () => {
  for (const packaged of [true, false]) {
    const { child, calls } = launchFixture({ packaged });
    child.emit('error', new Error('ENOENT'));
    assert.deepEqual(calls.slice(1), [['warn', '[display] XWayland relaunch failed: ENOENT'], ['start']]);
  }
});

test('synchronous spawn failure also continues normal startup', () => {
  const { calls } = launchFixture({ spawnError: new Error('EACCES') });
  assert.deepEqual(calls.slice(1), [['warn', '[display] XWayland relaunch failed: EACCES'], ['start']]);
});

test('explicit backend skips relaunch and starts the widget once', () => {
  assert.deepEqual(launchFixture({ argv: ['electron', '.', '--ozone-platform=wayland'] }).calls, [['start']]);
});

test('window positioning is available on X11 but not native Wayland', () => {
  for (const argv of [[], ['--ozone-platform=wayland'], ['--ozone-platform', 'wayland'], ['--ozone-platform=auto']]) {
    assert.equal(canPositionWindow({ platform: 'linux', env: waylandSession, argv }), false);
  }
  for (const argv of [['--ozone-platform=x11'], ['--ozone-platform', 'x11']]) {
    assert.equal(canPositionWindow({ platform: 'linux', env: waylandSession, argv }), true);
  }
  assert.equal(canPositionWindow({ platform: 'linux', env: { DISPLAY: ':0' }, argv: [] }), true);
  assert.equal(canPositionWindow({ platform: 'darwin', env: waylandSession, argv: [] }), true);
});

test('native Wayland resizes preserve saved coordinates in the actual persistence callback', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const source = main.slice(main.indexOf('function persistWindowBounds('), main.indexOf('function collapseFloatingBubble('))
    + main.slice(main.indexOf('function persistBoundsSoon()'), main.indexOf('function applyZoomFactor'));
  for (const positionable of [false, true]) {
    /** @type {(() => void) | undefined} */
    let pending;
    let saves = 0;
    const settings = { windowBounds: { x: 330, y: 148, width: 480, height: 620 } };
    const context = {
      settings, mainWindow: { isDestroyed: () => false, getBounds: () => ({ x: 0, y: 0, width: 500, height: 640 }) },
      shouldPersistWindowBounds: () => true, stopPersistBoundsTimer: () => {},
      setTimeout: (/** @type {() => void} */ fn) => { pending = fn; }, persistBoundsTimer: null,
      canPositionWindow: () => positionable, floatingBubbleState: { collapsed: false },
      keepIntendedSize: require('../../src/electron/windowState').keepIntendedSize, restoredBounds: (/** @type {unknown} */ saved) => saved,
      saveSettings: () => { saves++; }
    };
    vm.runInNewContext(source + '\npersistBoundsSoon();', context);
    assert.ok(pending);
    pending();
    assert.deepEqual(JSON.parse(JSON.stringify(settings.windowBounds)), { x: positionable ? 0 : 330, y: positionable ? 0 : 148, width: 500, height: 640 });
    assert.equal(saves, 1);
  }
});

test('package entry selects the backend before loading main', () => {
  const root = path.join(__dirname, '../..');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'src/electron/launch.js');
  const entry = fs.readFileSync(path.join(root, pkg.main), 'utf8');
  assert.match(entry, /startWithXWayland\(\{ app, start: \(\) => require\('\.\/main'\) \}\)/);
});

test('launcher inserts its backend before the switch terminator and preserves following data', () => {
  const { calls } = launchFixture({ argv: ['electron', '.', '--', '--ozone-platform=wayland', 'payload'] });
  assert.deepEqual(calls, [['spawn', '/runtime/electron', ['.', '--ozone-platform=x11', '--', '--ozone-platform=wayland', 'payload'], { detached: false, stdio: 'inherit' }]]);
});

test('explicit native Wayland keeps saved coordinates without WAYLAND_DISPLAY', () => {
  for (const argv of [['--ozone-platform=wayland'], ['--ozone-platform', 'wayland']]) {
    assert.equal(canPositionWindow({ platform: 'linux', env: { DISPLAY: ':0' }, argv }), false);
  }
});

test('backend-looking data after the terminator is not an effective switch', () => {
  assert.equal(shouldUseXWayland({ platform: 'linux', env: waylandSession, argv: ['--', '--ozone-platform=wayland'] }), true);
  assert.equal(canPositionWindow({ platform: 'linux', env: waylandSession, argv: ['--', '--ozone-platform=x11'] }), false);
  assert.equal(canPositionWindow({ platform: 'linux', env: { DISPLAY: ':0' }, argv: ['--', '--ozone-platform=wayland'] }), true);
});

test('suppressLinuxSystemContextMenu cancels system-context-menu on Linux X11 and XWayland', () => {
  for (const envAndArgv of [
    { env: { DISPLAY: ':0' }, argv: [] },
    { env: waylandSession, argv: ['electron', '.', '--ozone-platform=x11'] }
  ]) {
    const win = new EventEmitter();
    let prevented = 0;
    assert.equal(suppressLinuxSystemContextMenu(win, { platform: 'linux', ...envAndArgv }), true);
    win.emit('system-context-menu', { preventDefault: () => { prevented += 1; } });
    assert.equal(prevented, 1);

    // Calling again on the same window must not stack duplicate listeners.
    assert.equal(suppressLinuxSystemContextMenu(win, { platform: 'linux', ...envAndArgv }), true);
    assert.equal(win.listenerCount('system-context-menu'), 1);
  }
});

test('suppressLinuxSystemContextMenu skips non-Linux, native Wayland, and unusable windows', () => {
  /** @type {DisplayServerOptions[]} */
  const skipCases = [
    { platform: 'win32', env: { DISPLAY: ':0' }, argv: [] },
    { platform: 'darwin', env: { DISPLAY: ':0' }, argv: [] },
    { platform: 'linux', env: waylandSession, argv: [] },
    { platform: 'linux', env: { DISPLAY: ':0' }, argv: ['--ozone-platform=wayland'] }
  ];
  for (const options of skipCases) {
    const win = new EventEmitter();
    let prevented = 0;
    assert.equal(suppressLinuxSystemContextMenu(win, options), false);
    assert.equal(win.listenerCount('system-context-menu'), 0);
    win.emit('system-context-menu', { preventDefault: () => { prevented += 1; } });
    assert.equal(prevented, 0);
  }

  assert.equal(suppressLinuxSystemContextMenu(null, { platform: 'linux', env: { DISPLAY: ':0' }, argv: [] }), false);
  const destroyed = Object.assign(new EventEmitter(), { isDestroyed: () => true });
  assert.equal(suppressLinuxSystemContextMenu(destroyed, { platform: 'linux', env: { DISPLAY: ':0' }, argv: [] }), false);
});

test('mainWindow and dashboardWindow install Linux X11 system context menu suppression', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const createWindowSection = main.slice(main.indexOf('function createWindow('), main.indexOf('function createDashboardWindow('));
  const createDashboardSection = main.slice(main.indexOf('function createDashboardWindow('), main.indexOf('async function getDashboardHistory('));
  assert.match(createWindowSection, /suppressLinuxSystemContextMenu\(win\)/);
  assert.match(createDashboardSection, /suppressLinuxSystemContextMenu\(win\)/);
});

test('sanitizeAppImageEnv strips mount variables and stale APPDIR path entries', () => {
  assert.equal(sanitizeAppImageEnv({ ...waylandSession, PATH: '/usr/bin' }), undefined);

  const input = {
    ...waylandSession,
    APPIMAGE: '/app/Token Monitor.AppImage',
    APPIMAGE_EXTRACT_AND_RUN: '1',
    APPDIR: '/tmp/.mount_token1/',
    ARGV0: '/app/Token Monitor.AppImage',
    OWD: '/home/user',
    PATH: '/tmp/.mount_token1/usr/bin:/tmp/.mount_token1:/tmp/.mount_token12/bin:/usr/bin',
    LD_LIBRARY_PATH: '/tmp/.mount_token1/usr/lib:/tmp/.mount_token1/lib/',
    XDG_DATA_DIRS: '/tmp/.mount_token1/usr/share/:/usr/share',
    GSETTINGS_SCHEMA_DIR: '/tmp/.mount_token1/usr/share/glib-2.0/schemas'
  };
  const snapshot = { ...input };
  const cleaned = sanitizeAppImageEnv(input);
  assert.ok(cleaned);
  assert.deepEqual(input, snapshot);
  assert.equal('APPDIR' in cleaned, false);
  assert.equal('ARGV0' in cleaned, false);
  assert.equal('OWD' in cleaned, false);
  assert.equal('LD_LIBRARY_PATH' in cleaned, false);
  assert.equal('GSETTINGS_SCHEMA_DIR' in cleaned, false);
  assert.equal(cleaned.APPIMAGE, '/app/Token Monitor.AppImage');
  assert.equal(cleaned.APPIMAGE_EXTRACT_AND_RUN, '1');
  assert.equal(cleaned.PATH, '/tmp/.mount_token12/bin:/usr/bin');
  assert.equal(cleaned.XDG_DATA_DIRS, '/usr/share');
});

test('sanitizeAppImageEnv refuses to strip root path entries when APPDIR is /', () => {
  const cleaned = sanitizeAppImageEnv({
    ...waylandSession,
    APPDIR: '/',
    PATH: '/usr/bin:/bin',
    LD_LIBRARY_PATH: '/lib'
  });
  assert.ok(cleaned);
  assert.equal('APPDIR' in cleaned, false);
  assert.equal(cleaned.PATH, '/usr/bin:/bin');
  assert.equal(cleaned.LD_LIBRARY_PATH, '/lib');
});

test('packaged AppImage relaunch isolates fds before spawn and scrubs env', () => {
  /** @type {string[]} */
  const order = [];
  let restoreCalls = 0;
  const env = {
    ...waylandSession,
    APPIMAGE: '/app/Token Monitor.AppImage',
    APPDIR: '/tmp/.mount_token1',
    ARGV0: '/app/Token Monitor.AppImage',
    OWD: '/home/user',
    PATH: '/tmp/.mount_token1/usr/bin:/usr/bin'
  };
  const child = Object.assign(new EventEmitter(), {
    unref: () => { order.push('unref'); }
  });
  const app = { isPackaged: true, exit: (/** @type {number} */ code) => { order.push(`exit:${code}`); } };
  startWithXWayland({
    app,
    platform: 'linux',
    env,
    argv: ['electron', '.'],
    execPath: '/tmp/.mount_token1/token-monitor',
    start: () => order.push('start'),
    warn: () => order.push('warn'),
    isolateAppImageFds: () => {
      order.push('isolate');
      return () => { restoreCalls += 1; order.push('restore'); };
    },
    spawn: (_exec, _args, options) => {
      order.push('spawn');
      assert.ok(options.env);
      assert.equal('APPDIR' in options.env, false);
      assert.equal('ARGV0' in options.env, false);
      assert.equal('OWD' in options.env, false);
      assert.equal(options.env.PATH, '/usr/bin');
      return child;
    }
  });
  assert.deepEqual(order, ['isolate', 'spawn']);
  child.emit('spawn');
  assert.deepEqual(order, ['isolate', 'spawn', 'unref', 'exit:0']);
  assert.equal(restoreCalls, 0);
});

test('packaged AppImage relaunch restores fds on sync throw and async error before fallback', () => {
  for (const mode of ['sync', 'async']) {
    /** @type {string[]} */
    const order = [];
    const { child } = launchFixture({
      packaged: true,
      env: { ...waylandSession, APPIMAGE: '/app/Token Monitor.AppImage' },
      spawnError: mode === 'sync' ? new Error('EACCES') : undefined,
      isolateAppImageFds: () => {
        order.push('isolate');
        return () => order.push('restore');
      }
    });
    if (mode === 'async') {
      assert.deepEqual(order, ['isolate']);
      child.emit('error', new Error('ENOENT'));
      assert.equal(child.listenerCount('error'), 0);
    }
    assert.deepEqual(order, ['isolate', 'restore']);
  }
});

test('startWithXWayland does not isolate fds for dev or non-AppImage launches', () => {
  for (const options of [
    { packaged: false, env: { ...waylandSession, APPIMAGE: '/app/Token Monitor.AppImage' } },
    { packaged: true, env: waylandSession }
  ]) {
    let called = 0;
    launchFixture({
      ...options,
      isolateAppImageFds: () => {
        called += 1;
        return () => {};
      }
    });
    assert.equal(called, 0);
  }
});

test('markInheritedFdsCloseOnExec skips stdio, sets FD_CLOEXEC only when unset, and restores idempotently', () => {
  const F_GETFD = 1;
  const FD_CLOEXEC = 1;
  const fdFlags = new Map([
    [0, 0],
    [1, 0],
    [2, 0],
    [3, 0],
    [4, FD_CLOEXEC],
    [5, -1],
    [7, 0],
    [8, 0]
  ]);
  /** @type {Array<Array<string | number | undefined>>} */
  const calls = [];
  /** @type {PosixFcntl} */
  const fcntl = (fd, cmd, type, value) => {
    calls.push(cmd === F_GETFD ? [fd, 'GET'] : [fd, 'SET', type, value]);
    if (cmd === F_GETFD) return fdFlags.get(fd) ?? -1;
    if (fd === 8 || typeof value !== 'number') return -1;
    fdFlags.set(fd, value);
    return 0;
  };
  const restore = markInheritedFdsCloseOnExec({
    readdirSync: () => ['0', '1', '2', '3', '4', '5', '7', '8', 'not-an-fd'],
    loadFcntl: () => fcntl
  });
  assert.equal(fdFlags.get(0), 0);
  assert.equal(fdFlags.get(3), FD_CLOEXEC);
  assert.equal(fdFlags.get(4), FD_CLOEXEC);
  assert.equal(fdFlags.get(7), FD_CLOEXEC);
  assert.equal(fdFlags.get(8), 0);
  assert.deepEqual(calls, [
    [3, 'GET'],
    [3, 'SET', 'int', FD_CLOEXEC],
    [4, 'GET'],
    [5, 'GET'],
    [7, 'GET'],
    [7, 'SET', 'int', FD_CLOEXEC],
    [8, 'GET'],
    [8, 'SET', 'int', FD_CLOEXEC]
  ]);

  calls.length = 0;
  restore();
  restore();
  assert.equal(fdFlags.get(3), 0);
  assert.equal(fdFlags.get(7), 0);
  assert.deepEqual(calls, [
    [3, 'SET', 'int', 0],
    [7, 'SET', 'int', 0]
  ]);
});

test('markInheritedFdsCloseOnExec degrades to a no-op when fcntl or /proc/self/fd is unavailable', () => {
  const cases = [
    { loadFcntl: () => null, readdirSync: () => { throw new Error('should not read'); } },
    { loadFcntl: () => { throw new Error('no koffi'); }, readdirSync: () => { throw new Error('should not read'); } },
    { loadFcntl: () => () => 0, readdirSync: () => { throw new Error('ENOENT'); } }
  ];
  for (const deps of cases) {
    const restore = markInheritedFdsCloseOnExec(deps);
    assert.doesNotThrow(restore);
  }
});

test('AppImage relaunch closes inherited non-CLOEXEC pipes and scrubs env on Linux', { skip: process.platform !== 'linux' }, async (t) => {
  const koffi = require('koffi');
  const libc = koffi.load(null);
  const pipe = libc.func('int pipe(_Out_ int *fds)');
  const closeFd = libc.func('int close(int fd)');
  const writeFd = libc.func('intptr_t write(int fd, const uint8_t *buf, size_t count)');
  const fcntl = libc.func('int fcntl(int fd, int cmd, ...)');
  const F_GETFD = 1;
  const F_SETFD = 2;
  const FD_CLOEXEC = 1;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-linux-display-'));
  /** @type {number[]} */
  const spawnedPids = [];
  t.after(() => {
    for (const pid of spawnedPids) {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const helperScriptPath = path.join(tmpDir, 'helper.js');
  fs.writeFileSync(helperScriptPath, [
    "'use strict';",
    "const fs = require('node:fs');",
    'const reportPath = process.argv[2];',
    'const targets = [];',
    "for (const entry of fs.readdirSync('/proc/self/fd')) {",
    '  try { targets.push(fs.readlinkSync(`/proc/self/fd/${entry}`)); } catch {}',
    '}',
    'const report = {',
    '  pid: process.pid,',
    '  argv: process.argv.slice(2),',
    '  targets,',
    '  env: {',
    '    APPDIR: process.env.APPDIR,',
    '    ARGV0: process.env.ARGV0,',
    '    OWD: process.env.OWD,',
    '    PATH: process.env.PATH,',
    '    LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,',
    '    XDG_DATA_DIRS: process.env.XDG_DATA_DIRS,',
    '    GSETTINGS_SCHEMA_DIR: process.env.GSETTINGS_SCHEMA_DIR',
    '  }',
    '};',
    "fs.writeFileSync(`${reportPath}.tmp`, JSON.stringify(report));",
    "fs.renameSync(`${reportPath}.tmp`, reportPath);",
    'setInterval(() => {}, 10000);'
  ].join('\n'));

  /**
   * @param {string} name
   * @param {() => RestoreFds | null | undefined} [isolateAppImageFds]
   * @returns {Promise<{ report: { pid: number, argv: string[], targets: string[], env: ProcessEnvLike }, readTarget: string, written: number, err: number }>}
   */
  async function runScenario(name, isolateAppImageFds) {
    const fds = new Int32Array(2);
    assert.equal(pipe(fds), 0);
    const [readPipe, writePipe] = fds;
    let readClosed = false;
    // Ensure the read end starts without FD_CLOEXEC, matching AppImage's keepalive_pipe.
    const readFlags = fcntl(readPipe, F_GETFD);
    assert.ok(readFlags >= 0);
    if ((readFlags & FD_CLOEXEC) !== 0) {
      assert.equal(fcntl(readPipe, F_SETFD, 'int', readFlags & ~FD_CLOEXEC), 0);
    }
    const readTarget = fs.readlinkSync(`/proc/self/fd/${readPipe}`);
    const reportPath = path.join(tmpDir, `${name}.json`);
    const fakeMount = path.join(tmpDir, 'mount_old');
    // Build the child env explicitly instead of spreading process.env so
    // timezone-manifest checks do not record an env:TZ read while still
    // forwarding the preload probe settings to the spawned Node process.
    /** @type {ProcessEnvLike} */
    const env = {
      ...waylandSession,
      APPIMAGE: process.execPath,
      APPDIR: fakeMount,
      ARGV0: process.execPath,
      OWD: tmpDir,
      PATH: `${fakeMount}/usr/bin:${process.env.PATH || '/usr/bin'}`,
      LD_LIBRARY_PATH: `${fakeMount}/usr/lib`,
      XDG_DATA_DIRS: `${fakeMount}/usr/share:/usr/share`,
      GSETTINGS_SCHEMA_DIR: `${fakeMount}/usr/share/glib-2.0/schemas`
    };
    for (const key of ['NODE_OPTIONS', 'TZ_PROBE_DIR', 'TZ_PROBE_OWNER']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }

    /** @type {import('node:child_process').ChildProcess | undefined} */
    let childRef;
    /** @type {number | null} */
    let exitedWith = null;
    /** @type {Parameters<typeof startWithXWayland>[0]} */
    const launchOptions = {
      app: { isPackaged: true, exit: (code) => { exitedWith = code; } },
      platform: 'linux',
      env,
      argv: ['electron', helperScriptPath, reportPath],
      execPath: `${fakeMount}/electron`,
      start: () => { throw new Error('unexpected fallback start'); },
      warn: (msg) => { throw new Error(msg); },
      spawn: (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {RelaunchSpawnOptions} */ options) => {
        childRef = realSpawn(command, args, options);
        if (childRef.pid) spawnedPids.push(childRef.pid);
        return childRef;
      }
    };
    if (isolateAppImageFds !== undefined) launchOptions.isolateAppImageFds = isolateAppImageFds;
    startWithXWayland(launchOptions);

    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(reportPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fs.existsSync(reportPath), true, `${name} helper did not write report`);
      assert.equal(exitedWith, 0);
      const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

      // Once the parent closes its read end, writing succeeds iff the child leaked readPipe.
      readClosed = true;
      assert.equal(closeFd(readPipe), 0);
      const written = writeFd(writePipe, Buffer.from('x'), 1);
      const err = written < 0 ? koffi.errno() : 0;
      return { report, readTarget, written, err };
    } finally {
      if (childRef?.pid) {
        try { process.kill(childRef.pid, 'SIGTERM'); } catch { /* already exited */ }
      }
      if (!readClosed) closeFd(readPipe);
      closeFd(writePipe);
    }
  }

  const leaked = await runScenario('unfixed', () => () => {});
  assert.equal(leaked.report.targets.includes(leaked.readTarget), true);
  assert.equal(leaked.written, 1);

  const fixed = await runScenario('fixed');
  assert.equal(fixed.report.argv.includes('--ozone-platform=x11'), true);
  assert.equal(fixed.report.targets.includes(fixed.readTarget), false);
  assert.equal(fixed.written, -1);
  assert.equal(fixed.err, os.constants.errno.EPIPE);
  assert.equal('APPDIR' in fixed.report.env, false);
  assert.equal('ARGV0' in fixed.report.env, false);
  assert.equal('OWD' in fixed.report.env, false);
  assert.equal('LD_LIBRARY_PATH' in fixed.report.env, false);
  assert.equal('GSETTINGS_SCHEMA_DIR' in fixed.report.env, false);
  assert.ok(fixed.report.env.PATH);
  assert.equal(fixed.report.env.PATH.includes('mount_old'), false);
  assert.equal(fixed.report.env.XDG_DATA_DIRS, '/usr/share');
});
