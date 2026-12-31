'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const test = require('node:test');

function systemMessage(code) {
  const formatMessage = require('koffi').load('kernel32.dll')
    .func('uint32_t __stdcall FormatMessageW(uint32_t flags, void *source, uint32_t id, uint32_t language, void *buffer, uint32_t size, void *args)');
  const buffer = Buffer.alloc(1024);
  const length = formatMessage(0x1200, null, code, 0, buffer, buffer.length / 2, null);
  assert.ok(length > 0);
  return buffer.toString('utf16le', 0, length * 2).trim();
}

// The real helper against real windows of this process, or null where it cannot run.
async function startHelper(t) {
  const { compileWindowsDock } = require('../../scripts/build-windows-dock');
  const user32 = require('koffi').load('user32.dll');
  const createWindow = user32.func('intptr_t __stdcall CreateWindowExW(uint32_t ex, str16 cls, str16 name, uint32_t style, int x, int y, int width, int height, intptr_t parent, intptr_t menu, intptr_t instance, intptr_t data)');
  const destroyWindow = user32.func('bool __stdcall DestroyWindow(intptr_t hwnd)');
  // A tool window that takes no focus, like the dock's own. SS_NOTIFY has it take input.
  const open = () => {
    const hwnd = createWindow(0x08000080, 'Static', 'Token Monitor test', 0x80000100, 0, 0, 80, 200, 0, 0, 0, 0);
    assert.ok(hwnd);
    return hwnd;
  };

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'token-monitor-backdrop-'));
  const output = path.join(directory, 'backdrop.exe');
  const source = (name) => path.resolve(__dirname, '../../src/windows-dock', name);
  compileWindowsDock({ output, sources: [source('NativeCurve.cs'), source('DockBackdrop.cs')] });
  const child = spawn(output, [String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    child.stdin.end();
    const deadline = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(deadline);
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  child.stdin.on('error', () => {});
  const reports = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => {
    const { value, done } = await reports.next();
    return done ? { type: 'exit' } : JSON.parse(value);
  };
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  const update = (id, hwnd, key) => send({ op: 'update', id, hwnd: String(hwnd), x: 0, y: 0, width: 80, height: 200, opacity: 1, shapeKey: key,
    commands: [['M', 0, 0], ['L', 80, 0], ['L', 80, 200 - Number(key)], ['L', 0, 200], ['Z']] });

  const started = await next();
  // Outside a desktop session, over SSH for one, Windows denies the helper a compositor.
  // Its own errors are worded by it, this one by Windows in the user's language.
  if (started.type === 'error' && started.message.startsWith(systemMessage(0x80070005))) {
    t.skip('no desktop compositor in this session');
    return null;
  }
  assert.equal(started.type, 'ready', started.message);
  return { user32, child, open, destroyWindow, next, send, update };
}

// A stage closes with updates still in the pipe,
// and every other dock window shares the process that reads them.
test('the backdrop helper outlives content windows closed under their own updates', { skip: process.platform !== 'win32', timeout: 60000 }, async (t) => {
  const helper = await startHelper(t);
  if (!helper) return;
  const { child, open, destroyWindow, next, send, update } = helper;
  const rail = open();
  t.after(() => destroyWindow(rail));
  update('rail', rail, '0');
  assert.equal((await next()).type, 'attached');

  for (let round = 1; round <= 5; round += 1) {
    const stage = open();
    update(`stage-${round}`, stage, '0');
    const attached = await next();
    assert.deepEqual([attached.type, attached.id], ['attached', `stage-${round}`]);
    for (let frame = 1; frame <= 60; frame += 1) update(`stage-${round}`, stage, String(frame));
    destroyWindow(stage);
    for (let frame = 61; frame <= 90; frame += 1) update(`stage-${round}`, stage, String(frame));
    // One that is gone before the helper has heard of it at all.
    update(`late-${round}`, stage, '0');
    send({ op: 'dispose', id: `stage-${round}` });
    const other = open();
    update(`other-${round}`, other, '0');
    const after = await next();
    destroyWindow(other);
    assert.deepEqual([after.type, after.id], ['attached', `other-${round}`], JSON.stringify(after));
  }
  assert.equal(child.exitCode, null);
});

// An update comes through the pipe a frame or more after the window has moved.
test('the backdrop follows its content window without being told', { skip: process.platform !== 'win32', timeout: 60000 }, async (t) => {
  const helper = await startHelper(t);
  if (!helper) return;
  const { user32, open, destroyWindow, next, update } = helper;
  const showWindow = user32.func('bool __stdcall ShowWindow(intptr_t hwnd, int command)');
  const isWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
  const setWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int width, int height, uint32_t flags)');
  const getWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t hwnd, void *rect)');
  const rect = (hwnd) => {
    const buffer = Buffer.alloc(16);
    assert.ok(getWindowRect(hwnd, buffer));
    return [0, 4, 8, 12].map((offset) => buffer.readInt32LE(offset));
  };
  const rail = open();
  t.after(() => destroyWindow(rail));
  showWindow(rail, 4);
  update('rail', rail, '0');
  const glass = Number((await next()).hwnd);
  for (let step = 1; step <= 20; step += 1) {
    setWindowPos(rail, 0, step * 15, step * 10, 0, 0, 0x10 | 0x4 | 0x1);
    for (let waited = 0; waited < 100 && String(rect(glass)) !== String(rect(rail)); waited += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(rect(glass), rect(rail));
    assert.equal(isWindowVisible(glass), true);
  }
});

// A card's glass covers the work area's whole height, and with it a rail along the top or
// bottom. The card's region leaves that rail its input, which its glass must not take.
test('the backdrop passes input outside its content window on to what lies beneath', { skip: process.platform !== 'win32', timeout: 60000 }, async (t) => {
  const helper = await startHelper(t);
  if (!helper) return;
  const { user32, open, destroyWindow, next, update } = helper;
  const koffi = require('koffi');
  const point = koffi.struct({ x: 'long', y: 'long' });
  const windowFromPoint = user32.func('__stdcall', 'WindowFromPoint', 'intptr_t', [point]);
  const setWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t after, int x, int y, int width, int height, uint32_t flags)');
  const isWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
  const setWindowRgn = user32.func('int __stdcall SetWindowRgn(intptr_t hwnd, intptr_t region, bool redraw)');
  const createRectRgn = koffi.load('gdi32.dll').func('intptr_t __stdcall CreateRectRgn(int left, int top, int right, int bottom)');
  const rail = open();
  const card = open();
  t.after(() => { destroyWindow(card); destroyWindow(rail); });
  for (const hwnd of [rail, card]) setWindowPos(hwnd, -1, 0, 0, 0, 0, 0x40 | 0x10 | 0x2 | 0x1); // Topmost and shown, not activated.
  setWindowRgn(card, createRectRgn(0, 0, 80, 100), false);
  update('card', card, '0');
  const glass = Number((await next()).hwnd);
  assert.equal(isWindowVisible(glass), true);
  assert.equal(Number(windowFromPoint({ x: 40, y: 50 })), Number(card));
  assert.equal(Number(windowFromPoint({ x: 40, y: 150 })), Number(rail));
});
