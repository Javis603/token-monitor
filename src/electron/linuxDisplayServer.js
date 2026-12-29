'use strict';

const fs = require('node:fs');

const F_GETFD = 1;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const APPIMAGE_MOUNT_ENV_KEYS = ['APPDIR', 'ARGV0', 'OWD'];
const APPIMAGE_PATH_LIST_KEYS = ['PATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR'];
const noop = () => {};

// Linux display-server selection for the widget window.
//
// Electron on a Wayland session runs the widget as a native Wayland client,
// and Wayland lets only the compositor place toplevel windows. The x/y passed
// to BrowserWindow and setPosition() are then ignored (KWin centers the
// widget instead), getBounds() reports a synthesized origin rather than the
// real position, and 'moved' never fires — so neither half of the
// windowBounds save/restore in main.js works, and every launch reopens the
// widget mid-screen. Routing the widget through XWayland restores the X11
// placement semantics that code was written against. KDE and GNOME both keep
// XWayland available, and Plasma hands X11 apps the fractional scale through
// Xft.dpi ("apps apply scaling themselves"), so rendering stays sharp.
//
// The historical opt-outs (ELECTRON_OZONE_PLATFORM_HINT and
// --ozone-platform-hint) are gone: Electron ignores them and forces Wayland
// whenever WAYLAND_DISPLAY is set. Appending --ozone-platform through
// app.commandLine is also too late for the browser process: its children get
// the switch while the browser itself stays on Wayland. launch.js therefore
// relaunches with a real argv switch before creating a window, spawning the
// AppImage itself ($APPIMAGE) in packaged builds rather than process.execPath,
// which points into the runtime's transient mount. The explicit switch prevents a relaunch loop
// and still lets users select native Wayland.
//
// In an AppImage Type-2 launch, the runtime holds its FUSE mount open via a
// non-O_CLOEXEC keepalive pipe and mount dirfd (1023), and Electron also opens
// resource files under $APPDIR without O_CLOEXEC. Because child_process.spawn()
// only redirects stdio (fds 0..2), those descriptors leak into the relaunched
// AppImage and pin the first FUSE mount alive for the whole session. We mark
// inherited fds > 2 close-on-exec for the spawn call and scrub $APPDIR entries
// injected by AppRun from the child environment.
function sanitizeAppImageEnv(env = process.env) {
  if (!APPIMAGE_MOUNT_ENV_KEYS.some((key) => env[key] !== undefined)) return undefined;
  const cleaned = { ...env };
  for (const key of APPIMAGE_MOUNT_ENV_KEYS) delete cleaned[key];
  const rawAppDir = typeof env.APPDIR === 'string' ? env.APPDIR.replace(/\/+$/, '') : '';
  if (rawAppDir && rawAppDir !== '/') {
    const appDirPrefix = `${rawAppDir}/`;
    for (const key of APPIMAGE_PATH_LIST_KEYS) {
      if (typeof cleaned[key] !== 'string') continue;
      const filtered = cleaned[key]
        .split(':')
        .filter((entry) => entry.replace(/\/+$/, '') !== rawAppDir && !entry.startsWith(appDirPrefix));
      if (filtered.length === 0) {
        delete cleaned[key];
      } else {
        cleaned[key] = filtered.join(':');
      }
    }
  }
  return cleaned;
}

function loadPosixFcntl({ loadKoffi = () => require('koffi') } = {}) {
  try {
    return loadKoffi().load(null).func('int fcntl(int fd, int cmd, ...)');
  } catch {
    return null;
  }
}

function markInheritedFdsCloseOnExec({ readdirSync = fs.readdirSync, loadFcntl = loadPosixFcntl } = {}) {
  let fcntl;
  try {
    fcntl = loadFcntl();
    if (!fcntl) return noop;
    const entries = readdirSync('/proc/self/fd');
    const saved = [];
    for (const entry of entries) {
      const fd = Number(entry);
      if (!Number.isInteger(fd) || fd <= 2) continue;
      const flags = fcntl(fd, F_GETFD);
      if (flags >= 0 && (flags & FD_CLOEXEC) === 0) {
        if (fcntl(fd, F_SETFD, 'int', flags | FD_CLOEXEC) === 0) {
          saved.push([fd, flags]);
        }
      }
    }
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      for (const [fd, flags] of saved) {
        try {
          fcntl(fd, F_SETFD, 'int', flags);
        } catch {
          // Best-effort restore: the descriptor may have closed while spawning.
        }
      }
    };
  } catch {
    return noop;
  }
}

function switchArguments(argv) {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
}

function shouldUseXWayland({ platform = process.platform, env = process.env, argv = process.argv } = {}) {
  if (platform !== 'linux') return false;
  if (!env.WAYLAND_DISPLAY) return false;
  if (!env.DISPLAY) return false;
  return !switchArguments(argv).some((arg) => arg === '--ozone-platform' || arg.startsWith('--ozone-platform='));
}

function canPositionWindow({ platform = process.platform, env = process.env, argv = process.argv } = {}) {
  if (platform !== 'linux') return true;
  const switches = switchArguments(argv);
  const index = switches.indexOf('--ozone-platform');
  const backend = index === -1
    ? switches.find((arg) => arg.startsWith('--ozone-platform='))?.split('=')[1]
    : switches[index + 1];
  if (backend === 'wayland') return false;
  return !env.WAYLAND_DISPLAY || backend === 'x11';
}

function startWithXWayland({
  app, start,
  spawn = require('node:child_process').spawn,
  platform = process.platform,
  env = process.env,
  argv = process.argv,
  execPath = process.execPath,
  warn = console.warn,
  isolateAppImageFds = markInheritedFdsCloseOnExec
}) {
  if (!shouldUseXWayland({ platform, env, argv })) return start();
  const packaged = app.isPackaged;
  const appImageRelaunch = packaged && Boolean(env.APPIMAGE);
  const executable = appImageRelaunch ? env.APPIMAGE : execPath;
  const cleanedEnv = appImageRelaunch ? sanitizeAppImageEnv(env) : undefined;
  let spawned = false;
  let restoreFds = noop;
  const failed = (error) => {
    restoreFds();
    restoreFds = noop;
    warn(`[display] XWayland relaunch failed: ${error.message}`);
    if (!spawned) start();
  };
  const args = argv.slice(1);
  const end = args.indexOf('--');
  args.splice(end === -1 ? args.length : end, 0, '--ozone-platform=x11');
  const spawnOptions = {
    detached: packaged,
    stdio: packaged ? 'ignore' : 'inherit'
  };
  if (cleanedEnv) spawnOptions.env = cleanedEnv;
  if (appImageRelaunch && platform === 'linux') {
    restoreFds = isolateAppImageFds() || noop;
  }
  let child;
  try {
    child = spawn(executable, args, spawnOptions);
  } catch (error) {
    failed(error);
    return;
  }
  child.once('error', failed);
  child.once('spawn', () => {
    spawned = true;
    restoreFds = noop;
    if (packaged) {
      child.unref();
      app.exit(0);
    }
  });
  // Keep the development command alive so npm owns the app until it finishes.
  if (!packaged) child.once('exit', (code) => { if (spawned) app.exit(code ?? 1); });
}

const suppressedSystemContextMenuWindows = new WeakSet();

// Right-clicking a frameless window's `-webkit-app-region: drag` surface on
// Linux X11 triggers Electron's `system-context-menu` and sends
// `_GTK_SHOW_WINDOW_MENU` to the window manager. Under GNOME Shell/Mutter X11
// this hits a BoxPointer NaN allocation and can leave a synchronous
// `Virtual core pointer` passive grab frozen after the next left click (#1011).
// Suppressing the WM window menu on X11 preserves native dragging and renderer
// `contextmenu` handling on `no-drag` controls.
function suppressLinuxSystemContextMenu(win, { platform = process.platform, env = process.env, argv = process.argv } = {}) {
  if (platform !== 'linux' || !canPositionWindow({ platform, env, argv })) return false;
  if (!win || typeof win.on !== 'function' || win.isDestroyed?.()) return false;
  if (suppressedSystemContextMenuWindows.has(win)) return true;
  suppressedSystemContextMenuWindows.add(win);
  win.on('system-context-menu', (event) => {
    event?.preventDefault?.();
  });
  return true;
}

module.exports = {
  shouldUseXWayland,
  canPositionWindow,
  startWithXWayland,
  sanitizeAppImageEnv,
  markInheritedFdsCloseOnExec,
  suppressLinuxSystemContextMenu
};
