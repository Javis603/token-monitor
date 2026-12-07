'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const {
  attachWindowsAccentDragMaterial,
  supportsAccentDragMaterial
} = require('../../src/electron/windowsAccentDragMaterial');

function fixture({ accentActive = true, setResults = [], restoreDelayMs = 5 } = {}) {
  const win = new EventEmitter();
  const calls = [];
  const state = { accentActive, destroyed: false };
  win.isDestroyed = () => state.destroyed;
  const setDragSuppressed = suppressed => {
    calls.push(suppressed);
    return setResults.length ? setResults.shift() : true;
  };
  return {
    win,
    calls,
    state,
    attach: options => attachWindowsAccentDragMaterial(win, () => state.accentActive, setDragSuppressed, {
      platform: 'win32',
      release: '10.0.19045',
      restoreDelayMs,
      ...options
    })
  };
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('Windows 10 1903 through pre-Windows-11 builds use drag material suppression', () => {
  assert.equal(supportsAccentDragMaterial('10.0.18362'), true);
  assert.equal(supportsAccentDragMaterial('10.0.19045'), true);
  assert.equal(supportsAccentDragMaterial('10.0.20348'), true);
  assert.equal(supportsAccentDragMaterial('10.0.17763'), false);
  assert.equal(supportsAccentDragMaterial('10.0.22000'), false);
  assert.equal(supportsAccentDragMaterial('10.0.22631'), false);
});

test('unsupported platforms and releases do not install listeners', () => {
  for (const options of [
    { platform: 'darwin', release: '10.0.19045' },
    { platform: 'win32', release: '10.0.22000' },
    { platform: 'win32', release: '10.0.17763' }
  ]) {
    const f = fixture();
    assert.equal(f.attach(options), false);
    for (const event of ['will-move', 'move', 'will-resize', 'resize']) assert.equal(f.win.listenerCount(event), 0);
  }
});

test('move activity suppresses Accent once and restores it after the window goes idle', async () => {
  const f = fixture();
  assert.equal(f.attach(), true);
  for (const event of ['will-move', 'move', 'will-resize', 'resize']) assert.equal(f.win.listenerCount(event), 1);

  f.win.emit('move');
  f.win.emit('move');
  assert.deepEqual(f.calls, [true]);

  await delay(12);
  assert.deepEqual(f.calls, [true, false]);
});

test('continued move and resize activity delays Accent restoration', async () => {
  const f = fixture({ restoreDelayMs: 12 });
  f.attach();

  f.win.emit('will-move');
  await delay(8);
  f.win.emit('resize');
  await delay(8);
  assert.deepEqual(f.calls, [true]);
  await delay(8);
  assert.deepEqual(f.calls, [true, false]);
});

test('activity retries suppression until Accent is active and the policy apply succeeds', async () => {
  const f = fixture({ accentActive: false, setResults: [false, true] });
  f.attach();

  f.win.emit('move');
  assert.deepEqual(f.calls, []);

  f.state.accentActive = true;
  f.win.emit('move');
  assert.deepEqual(f.calls, [true]);

  f.win.emit('move');
  assert.deepEqual(f.calls, [true, true]);

  await delay(12);
  assert.deepEqual(f.calls, [true, true, false]);
});

test('closing the window clears the restore timer without resurrecting the Accent policy', async () => {
  const f = fixture();
  f.attach();
  f.win.emit('move');
  f.state.destroyed = true;
  f.win.emit('closed');
  await delay(12);
  assert.deepEqual(f.calls, [true]);
});
