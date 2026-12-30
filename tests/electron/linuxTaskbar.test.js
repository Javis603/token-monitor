// @ts-check
'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  CLIENT_MESSAGE,
  NET_WM_STATE_ADD,
  NET_WM_STATE_REMOVE,
  ROOT_EVENT_MASK,
  SOURCE_APPLICATION,
  applyLinuxSkipTaskbar,
  createX11Api,
  supportsLinuxSkipTaskbar
} = require('../../src/electron/linuxTaskbar');

const x11Env = { DISPLAY: ':0' };
const waylandEnv = { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' };
const xwaylandArgv = ['electron', '.', '--ozone-platform=x11'];

/**
 * @param {number} id
 * @param {number} [byteLength]
 */
function makeHandle(id, byteLength = 8) {
  const buf = Buffer.alloc(byteLength);
  if (byteLength >= 8) buf.writeBigUInt64LE(BigInt(id), 0);
  else buf.writeUInt32LE(id, 0);
  return buf;
}

function makeWindow({ id = 0x2a00007, visible = false, destroyed = false, handle = makeHandle(id) } = {}) {
  const win = /** @type {any} */ (new EventEmitter());
  let isVis = visible;
  let isDest = destroyed;
  win.isVisible = () => isVis;
  win.isDestroyed = () => isDest;
  win.getNativeWindowHandle = () => handle;
  win.setVisible = (/** @type {boolean} */ value) => { isVis = value; };
  win.destroy = () => { isDest = true; };
  return win;
}

/**
 * @param {{ result?: boolean, throwError?: Error | null }} [options]
 */
function makeFakeApi({ result = true, throwError = null } = {}) {
  /** @type {Array<[number, boolean]>} */
  const calls = [];
  return {
    calls,
    api: {
      setSkipTaskbar(/** @type {number} */ windowId, /** @type {boolean} */ skip) {
        calls.push([windowId, skip]);
        if (throwError) throw throwError;
        return result;
      }
    }
  };
}

test('supportsLinuxSkipTaskbar enables Linux X11 and XWayland but not native Wayland or other platforms', () => {
  const { api } = makeFakeApi();
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: x11Env, argv: [], api }), true);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: waylandEnv, argv: xwaylandArgv, api }), true);

  // Native Wayland (implicit or explicit) and missing DISPLAY stay unsupported.
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: waylandEnv, argv: [], api }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: x11Env, argv: ['--ozone-platform=wayland'], api }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: x11Env, argv: ['--ozone-platform', 'wayland'], api }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' }, argv: [], api }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: {}, argv: [], api }), false);

  // Missing libX11 or non-Linux platforms report false.
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'linux', env: x11Env, argv: [], api: false }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'win32', env: x11Env, argv: [], api }), false);
  assert.equal(supportsLinuxSkipTaskbar({ platform: 'darwin', env: x11Env, argv: [], api }), false);
});

test('applyLinuxSkipTaskbar avoids X11 calls and listeners for windows that never hide their taskbar entry', () => {
  const { api, calls } = makeFakeApi();
  const win = makeWindow({ visible: false });
  assert.equal(applyLinuxSkipTaskbar(win, false, { platform: 'linux', env: x11Env, argv: [], api }), true);
  assert.deepEqual(calls, []);
  assert.equal(win.listenerCount('show'), 0);
  assert.equal(win.listenerCount('restore'), 0);
});

test('applyLinuxSkipTaskbar defers until show for hidden windows and reapplies on show/restore without stacking listeners', () => {
  const { api, calls } = makeFakeApi();
  const win = makeWindow({ id: 0x3400001, visible: false });
  const opts = { platform: 'linux', env: waylandEnv, argv: xwaylandArgv, api };

  assert.equal(applyLinuxSkipTaskbar(win, true, opts), true);
  assert.equal(applyLinuxSkipTaskbar(win, true, opts), true);
  assert.deepEqual(calls, []);
  assert.equal(win.listenerCount('show'), 1);
  assert.equal(win.listenerCount('restore'), 1);

  win.setVisible(true);
  win.emit('show');
  win.emit('restore');
  assert.deepEqual(calls, [
    [0x3400001, true],
    [0x3400001, true]
  ]);
});

test('applyLinuxSkipTaskbar toggles live on visible windows and clears deferred state when turning off while hidden', () => {
  const { api, calls } = makeFakeApi();
  const win = makeWindow({ id: 0x1800009, visible: true });
  const opts = { platform: 'linux', env: x11Env, argv: [], api };

  // Visible enable -> immediate X11 ADD; visible disable -> immediate X11 REMOVE and cleared tracking.
  assert.equal(applyLinuxSkipTaskbar(win, true, opts), true);
  assert.equal(applyLinuxSkipTaskbar(win, false, opts), true);
  win.emit('show');
  win.emit('restore');
  assert.deepEqual(calls, [
    [0x1800009, true],
    [0x1800009, false]
  ]);

  // Re-enable, hide, then disable while hidden (e.g. exiting tray-only mode with hideAppIcon off):
  // next show must send REMOVE once so a WM that preserved the state restores the taskbar entry.
  assert.equal(applyLinuxSkipTaskbar(win, true, opts), true);
  win.setVisible(false);
  assert.equal(applyLinuxSkipTaskbar(win, false, opts), true);
  assert.equal(calls.length, 3);

  win.setVisible(true);
  win.emit('show');
  win.emit('show');
  assert.deepEqual(calls, [
    [0x1800009, true],
    [0x1800009, false],
    [0x1800009, true],
    [0x1800009, false]
  ]);
  assert.equal(win.listenerCount('show'), 1);
});

test('applyLinuxSkipTaskbar guards non-Linux, native Wayland, destroyed/invalid windows, and X11 errors', () => {
  const { api, calls } = makeFakeApi();
  const win = makeWindow({ visible: true });

  assert.equal(applyLinuxSkipTaskbar(win, true, { platform: 'win32', env: x11Env, argv: [], api }), false);
  assert.equal(applyLinuxSkipTaskbar(win, true, { platform: 'linux', env: waylandEnv, argv: [], api }), false);
  assert.equal(applyLinuxSkipTaskbar(null, true, { platform: 'linux', env: x11Env, argv: [], api }), false);
  assert.equal(applyLinuxSkipTaskbar(makeWindow({ visible: true, destroyed: true }), true, { platform: 'linux', env: x11Env, argv: [], api }), false);
  assert.equal(applyLinuxSkipTaskbar(makeWindow({ visible: true, handle: Buffer.alloc(2) }), true, { platform: 'linux', env: x11Env, argv: [], api }), false);
  assert.equal(applyLinuxSkipTaskbar(makeWindow({ id: 0, visible: true }), true, { platform: 'linux', env: x11Env, argv: [], api }), false);
  assert.deepEqual(calls, []);

  // 4-byte native handle (ILP32) is also accepted.
  const win32Bit = makeWindow({ id: 0x420001, visible: true, handle: makeHandle(0x420001, 4) });
  assert.equal(applyLinuxSkipTaskbar(win32Bit, true, { platform: 'linux', env: x11Env, argv: [], api }), true);
  assert.deepEqual(calls, [[0x420001, true]]);

  // Throwing X11 bindings are caught rather than crashing window transitions.
  const failing = makeFakeApi({ throwError: new Error('X11 fault') });
  assert.equal(applyLinuxSkipTaskbar(win, true, { platform: 'linux', env: x11Env, argv: [], api: failing.api }), false);
});

test('createX11Api sends EWMH _NET_WM_STATE ClientMessages and always closes the Display handle', () => {
  /** @type {any[]} */
  const sentEvents = [];
  let closed = 0;
  let synced = 0;
  let openResult = /** @type {any} */ ({ ptr: 'display' });
  let sendResult = 1;
  /** @type {Record<string, number>} */
  const atoms = {
    _NET_WM_STATE: 301,
    _NET_WM_STATE_SKIP_TASKBAR: 302,
    _NET_WM_STATE_SKIP_PAGER: 303
  };
  /** @type {any} */
  let structDef = null;

  const mockKoffi = {
    array: (/** @type {string} */ type, /** @type {number} */ len) => ({ kind: 'array', type, len }),
    pointer: (/** @type {any} */ target) => ({ kind: 'pointer', target }),
    struct: (/** @type {any} */ fields) => {
      structDef = fields;
      return { kind: 'struct', fields };
    },
    load: (/** @type {string} */ lib) => {
      assert.equal(lib, 'libX11.so.6');
      return {
        func: (/** @type {string} */ signatureOrName) => {
          if (signatureOrName.includes('XOpenDisplay')) return () => openResult;
          if (signatureOrName.includes('XCloseDisplay')) return () => { closed += 1; return 0; };
          if (signatureOrName.includes('XDefaultRootWindow')) return () => 0x100;
          if (signatureOrName.includes('XInternAtom')) return (/** @type {any} */ _d, /** @type {string} */ name) => atoms[name] || 0;
          if (signatureOrName.includes('XSendEvent')) {
            return (/** @type {any} */ d, /** @type {number} */ w, /** @type {number} */ prop, /** @type {number} */ mask, /** @type {any} */ ev) => {
              sentEvents.push({ d, w, prop, mask, ev });
              return sendResult;
            };
          }
          if (signatureOrName.includes('XSync')) return () => { synced += 1; return 1; };
          throw new Error(`unexpected symbol: ${signatureOrName}`);
        }
      };
    }
  };

  const api = createX11Api(mockKoffi);
  assert.deepEqual(structDef?.pad, { kind: 'array', type: 'long', len: 12 });

  assert.equal(api.setSkipTaskbar(0x5500002, true), true);
  assert.equal(api.setSkipTaskbar(0x5500002, false), true);
  assert.equal(synced, 2);
  assert.equal(closed, 2);
  assert.equal(sentEvents.length, 2);
  assert.deepEqual(sentEvents[0], {
    d: openResult,
    w: 0x100,
    prop: 0,
    mask: ROOT_EVENT_MASK,
    ev: {
      type: CLIENT_MESSAGE,
      serial: 0,
      send_event: 1,
      display: openResult,
      window: 0x5500002,
      message_type: 301,
      format: 32,
      data: [NET_WM_STATE_ADD, 302, 303, SOURCE_APPLICATION, 0],
      pad: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    }
  });
  assert.deepEqual(sentEvents[1].ev.data, [NET_WM_STATE_REMOVE, 302, 303, SOURCE_APPLICATION, 0]);

  // XSendEvent returning 0 reports false while still closing display.
  sendResult = 0;
  assert.equal(api.setSkipTaskbar(0x5500002, true), false);
  assert.equal(closed, 3);

  // Missing required atom returns false and still closes display.
  sendResult = 1;
  atoms._NET_WM_STATE_SKIP_TASKBAR = 0;
  assert.equal(api.setSkipTaskbar(0x5500002, true), false);
  assert.equal(closed, 4);

  // Null XOpenDisplay returns false without closing.
  openResult = null;
  assert.equal(api.setSkipTaskbar(0x5500002, true), false);
  assert.equal(closed, 4);
});

test('main process exposes skipTaskbarSupported and routes Linux taskbar state alongside setSkipTaskbar', () => {
  const main = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.match(main, /skipTaskbarSupported:\s*process\.platform === 'win32' \|\| process\.platform === 'darwin' \|\| supportsLinuxSkipTaskbar\(\)/);
  assert.match(main, /applyLinuxSkipTaskbar\(mainWindow,\s*skip\)/);
  assert.match(main, /applyLinuxSkipTaskbar\(mainWindow,\s*true\)/);

  const presentation = fs.readFileSync(path.join(__dirname, '../../src/electron/windowPresentation.mts'), 'utf8');
  assert.match(presentation, /applyLinuxSkipTaskbar\(win,\s*skipTaskbar,\s*\{\s*platform\s*\}\)/);
  assert.match(presentation, /applyLinuxSkipTaskbar\(win,\s*true,\s*\{\s*platform\s*\}\)/);
});
