'use strict';

// Run in Electron, never in the user's app or profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { app, BrowserWindow, BaseWindow } = require('electron');
const koffi = require('koffi');
const { installWindowsNonActivatingInput } = require('../../src/electron/windowsNonActivatingInput');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'tm-dock-input-')));
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  require('node:v8').setFlagsFromString('--expose_gc');
  const gc = require('node:vm').runInNewContext('gc');
  const user32 = koffi.load('user32.dll');
  // Send from a worker thread. A synchronous Koffi call on the UI thread
  // would itself dispatch the message on Koffi's alternate stack.
  const send = promisify(user32.func('intptr_t __stdcall SendMessageW(uintptr_t hwnd, uint32 msg, uintptr_t wp, intptr_t lp)').async);
  const WM_MOUSEACTIVATE = 0x21;
  const MA_NOACTIVATE = 3;
  const leftDownOnClient = (0x0201 << 16) | 1; // WM_LBUTTONDOWN, HTCLIENT

  for (const Window of [BrowserWindow, BaseWindow]) {
    const win = new Window({
      show: false, frame: false, focusable: false, transparent: true, type: 'toolbar',
      width: 80, height: 80, resizable: false, movable: false, skipTaskbar: true
    });
    assert.ok(installWindowsNonActivatingInput(win, { logger: console.error }));
    const handle = win.getNativeWindowHandle();
    const hwnd = handle.length === 8 ? handle.readBigUInt64LE() : handle.readUInt32LE();
    for (let i = 0; i < 3; i++) {
      assert.equal(await send(hwnd, WM_MOUSEACTIVATE, hwnd, leftDownOnClient), MA_NOACTIVATE,
        `${Window.name} must retain press ${i + 1} without activating`);
    }

    let moves = 0;
    let resizes = 0;
    win.on('move', () => { moves++; gc(); });
    win.on('resize', () => { resizes++; gc(); });
    for (let i = 0; i < 6; i++) {
      win.setBounds({ x: 100 + i * 10, y: 100, width: 100 + i * 10, height: 100 });
    }
    assert.ok(moves && resizes, 'must exercise GC in both move and resize listeners');
    console.log(`${Window.name}: 3 presses retained, GC on ${moves} moves and ${resizes} resizes`);
    win.destroy();
  }
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
